//! Placeholder backend. Zig. It registers task folders and runs their binaries.
//! A task folder holds manifest.json and the binary named in that manifest.

const std = @import("std");

pub const Task = struct {
    id: []const u8,
    name: []const u8,
    binary: []const u8,
    schema: []const u8,
};

const LoadedManifest = struct {
    parsed: std.json.Parsed(std.json.Value),
    bytes: []u8,
    name: []const u8,
    binary: []const u8,
    schema: std.json.Value,

    fn deinit(self: LoadedManifest, gpa: std.mem.Allocator) void {
        self.parsed.deinit();
        gpa.free(self.bytes);
    }
};

pub const Backend = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    endpoints: []const u8,

    pub fn listTasks(self: Backend) ![]Task {
        var tasks: std.ArrayList(Task) = .empty;
        errdefer {
            for (tasks.items) |task| freeTask(self.gpa, task);
            tasks.deinit(self.gpa);
        }

        var dir = std.Io.Dir.cwd().openDir(self.io, self.endpoints, .{ .iterate = true }) catch |err| switch (err) {
            error.FileNotFound => return tasks.toOwnedSlice(self.gpa),
            else => return err,
        };
        defer dir.close(self.io);

        var iterator = dir.iterate();
        while (try iterator.next(self.io)) |entry| {
            if (entry.kind != .directory) continue;
            const task = self.readTask(dir, entry.name) catch continue;
            try tasks.append(self.gpa, task);
        }
        return tasks.toOwnedSlice(self.gpa);
    }

    pub const TaskOutput = struct {
        ok: bool,
        body: []u8,
    };

    pub fn run(self: Backend, task_id: []const u8, payload: []const u8) !TaskOutput {
        const manifest = self.loadManifest(task_id) catch |err| switch (err) {
            error.InvalidManifest => {
                return .{ .ok = false, .body = try self.gpa.dupe(u8, "{\"error\":\"manifest schema is missing or invalid\"}") };
            },
            else => return err,
        };
        defer manifest.deinit(self.gpa);

        const binary_path = try std.fs.path.join(self.gpa, &.{ self.endpoints, task_id, manifest.binary });
        defer self.gpa.free(binary_path);

        var child = try std.process.spawn(self.io, .{
            .argv = &.{binary_path},
            .stdin = .pipe,
            .stdout = .pipe,
            .stderr = .pipe,
        });
        errdefer child.kill(self.io);

        if (child.stdin) |stdin| {
            var buffer: [4096]u8 = undefined;
            var writer = stdin.writerStreaming(self.io, &buffer);
            try writer.interface.writeAll(payload);
            try writer.interface.flush();
            stdin.close(self.io);
            child.stdin = null;
        }

        var stdout_buffer: [4096]u8 = undefined;
        var stderr_buffer: [4096]u8 = undefined;
        const stdout = if (child.stdout) |file| blk: {
            var reader = file.readerStreaming(self.io, &stdout_buffer);
            break :blk try reader.interface.allocRemaining(self.gpa, .unlimited);
        } else try self.gpa.dupe(u8, "");
        errdefer self.gpa.free(stdout);

        const stderr = if (child.stderr) |file| blk: {
            var reader = file.readerStreaming(self.io, &stderr_buffer);
            break :blk try reader.interface.allocRemaining(self.gpa, .limited(64 * 1024));
        } else try self.gpa.dupe(u8, "");
        defer self.gpa.free(stderr);

        const term = try child.wait(self.io);
        if (!term.success()) {
            std.debug.print("task {s} failed: {s}\n", .{ task_id, stderr });
            if (stdout.len > 0) {
                return .{ .ok = false, .body = stdout };
            }
            self.gpa.free(stdout);
            return .{ .ok = false, .body = try self.gpa.dupe(u8, stderr) };
        }
        return .{ .ok = true, .body = stdout };
    }

    pub fn runStreaming(self: Backend, task_id: []const u8, payload: []const u8, request: *std.http.Server.Request) !void {
        const manifest = self.loadManifest(task_id) catch |err| switch (err) {
            error.InvalidManifest => {
                try request.respond("{\"error\":\"manifest schema is missing or invalid\"}", .{
                    .status = .bad_gateway,
                    .keep_alive = false,
                    .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }},
                });
                return;
            },
            else => return err,
        };
        defer manifest.deinit(self.gpa);

        const binary_path = try std.fs.path.join(self.gpa, &.{ self.endpoints, task_id, manifest.binary });
        defer self.gpa.free(binary_path);

        var child = try std.process.spawn(self.io, .{
            .argv = &.{binary_path},
            .stdin = .pipe,
            .stdout = .pipe,
            .stderr = .pipe,
        });
        errdefer child.kill(self.io);

        if (child.stdin) |stdin| {
            var buffer: [4096]u8 = undefined;
            var writer = stdin.writerStreaming(self.io, &buffer);
            try writer.interface.writeAll(payload);
            try writer.interface.flush();
            stdin.close(self.io);
            child.stdin = null;
        }

        var stderr_job: StderrRead = .{
            .io = self.io,
            .gpa = self.gpa,
            .file = child.stderr,
            .text = &.{},
        };
        const stderr_thread = if (child.stderr != null) std.Thread.spawn(.{}, StderrRead.run, .{&stderr_job}) catch null else null;
        if (stderr_thread == null and child.stderr != null) StderrRead.run(&stderr_job);

        var stdout_buffer: [4096]u8 = undefined;
        var chunk: [4096]u8 = undefined;
        var stream_buffer: [16 * 1024]u8 = undefined;
        var body_writer: ?std.http.BodyWriter = null;
        if (child.stdout) |file| {
            var reader = file.readerStreaming(self.io, &stdout_buffer);
            while (true) {
                var slices: [1][]u8 = .{chunk[0..]};
                const n = reader.interface.readVec(&slices) catch |err| switch (err) {
                    error.EndOfStream => break,
                    else => break,
                };
                if (n == 0) continue;
                if (body_writer == null) {
                    body_writer = try request.respondStreaming(&stream_buffer, .{
                        .respond_options = .{
                            .keep_alive = false,
                            .extra_headers = &.{.{
                                .name = "content-type",
                                .value = "application/x-ndjson",
                            }},
                        },
                    });
                }
                try body_writer.?.writer.writeAll(chunk[0..n]);
                try body_writer.?.writer.flush();
                try body_writer.?.flush();
            }
        }

        if (stderr_thread) |thread| thread.join() else if (child.stderr != null and stderr_job.text.len == 0) {
            // The inline read already filled stderr_job.
        }
        defer if (stderr_job.text.len != 0) self.gpa.free(stderr_job.text);
        if (child.stderr != null) child.stderr = null;

        const term = try child.wait(self.io);
        if (body_writer) |*writer| {
            if (!term.success()) {
                std.debug.print("task {s} failed: {s}\n", .{ task_id, stderr_job.text });
            }
            try writer.end();
            return;
        }
        if (!term.success()) {
            std.debug.print("task {s} failed: {s}\n", .{ task_id, stderr_job.text });
            try request.respond(if (stderr_job.text.len != 0) stderr_job.text else "task failed\n", .{
                .status = .bad_gateway,
                .keep_alive = false,
                .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }},
            });
            return;
        }
        try request.respond("", .{
            .keep_alive = false,
            .extra_headers = &.{.{ .name = "content-type", .value = "application/x-ndjson" }},
        });
    }

    fn readTask(self: Backend, endpoints: std.Io.Dir, id: []const u8) !Task {
        const manifest = try self.loadManifestFrom(endpoints, id);
        defer manifest.deinit(self.gpa);
        return .{
            .id = try self.gpa.dupe(u8, id),
            .name = try self.gpa.dupe(u8, manifest.name),
            .binary = try self.gpa.dupe(u8, manifest.binary),
            .schema = try std.json.Stringify.valueAlloc(self.gpa, manifest.schema, .{}),
        };
    }

    fn loadManifest(self: Backend, task_id: []const u8) !LoadedManifest {
        var dir = try std.Io.Dir.cwd().openDir(self.io, self.endpoints, .{});
        defer dir.close(self.io);
        return self.loadManifestFrom(dir, task_id);
    }

    fn loadManifestFrom(self: Backend, endpoints: std.Io.Dir, task_id: []const u8) !LoadedManifest {
        const path = try std.fs.path.join(self.gpa, &.{ task_id, "manifest.json" });
        defer self.gpa.free(path);
        const bytes = try endpoints.readFileAlloc(self.io, path, self.gpa, .limited(1024 * 1024));
        errdefer self.gpa.free(bytes);
        // Unescaped JSON strings can point into `bytes`, so the file buffer
        // stays alive until the parsed manifest is released.
        const parsed = std.json.parseFromSlice(std.json.Value, self.gpa, bytes, .{}) catch return error.InvalidManifest;
        errdefer parsed.deinit();
        const checked = checkManifest(parsed.value, task_id) catch return error.InvalidManifest;
        return .{
            .parsed = parsed,
            .bytes = bytes,
            .name = checked.name,
            .binary = checked.binary,
            .schema = checked.schema,
        };
    }
};

const CheckedManifest = struct {
    name: []const u8,
    binary: []const u8,
    schema: std.json.Value,
};

fn checkManifest(value: std.json.Value, task_id: []const u8) !CheckedManifest {
    if (value != .object) return error.InvalidManifest;
    const name = if (value.object.get("name")) |field| blk: {
        if (field != .string or field.string.len == 0) return error.InvalidManifest;
        break :blk field.string;
    } else task_id;
    const binary = if (value.object.get("binary")) |field| blk: {
        if (field != .string or !validBinary(field.string)) return error.InvalidManifest;
        break :blk field.string;
    } else "task";
    const schema = value.object.get("schema") orelse return error.InvalidManifest;
    if (!validSchema(schema)) return error.InvalidManifest;
    return .{ .name = name, .binary = binary, .schema = schema };
}

fn validBinary(binary: []const u8) bool {
    if (binary.len == 0 or binary.len > 80) return false;
    if (std.mem.indexOfScalar(u8, binary, '/') != null) return false;
    if (std.mem.eql(u8, binary, ".") or std.mem.eql(u8, binary, "..")) return false;
    return true;
}

fn validSchema(schema: std.json.Value) bool {
    if (schema != .object) return false;
    if (schema.object.get("type")) |kind| {
        if (kind != .string or !std.mem.eql(u8, kind.string, "object")) return false;
    }
    if (schema.object.get("properties")) |properties| {
        if (properties != .object) return false;
        var iterator = properties.object.iterator();
        while (iterator.next()) |entry| {
            if (entry.value_ptr.* != .object) return false;
        }
        if (properties.object.count() > 0) {
            if (schema.object.get("required")) |required| {
                if (required != .array) return false;
                for (required.array.items) |item| {
                    if (item != .string) return false;
                    if (properties.object.get(item.string) == null) return false;
                }
            }
            return true;
        }
    }
    const method = schema.object.get("method");
    const parameters = schema.object.get("parameters");
    const payload = schema.object.get("payload");
    if (method == null and parameters == null and payload == null) return false;
    if (method) |value| {
        if (value == .string) {
            if (value.string.len == 0) return false;
        } else if (value == .array) {
            if (value.array.items.len == 0) return false;
            for (value.array.items) |item| {
                if (item != .string or item.string.len == 0) return false;
            }
        } else if (value != .object) return false;
    }
    if (parameters) |value| {
        if (value != .object) return false;
    }
    if (payload) |value| {
        if (value != .object) return false;
    }
    return true;
}

pub fn freeTask(gpa: std.mem.Allocator, task: Task) void {
    gpa.free(task.id);
    gpa.free(task.name);
    gpa.free(task.binary);
    gpa.free(task.schema);
}

pub fn main(init: std.process.Init) !void {
    const endpoints = init.environ_map.get("DESK_ENDPOINTS") orelse "endpoints";
    const port_text = init.environ_map.get("DESK_BACKEND_PORT") orelse "8787";
    const port = try std.fmt.parseInt(u16, port_text, 10);
    const host = init.environ_map.get("DESK_BACKEND_HOST") orelse "127.0.0.1";

    const backend: Backend = .{
        .io = init.io,
        .gpa = init.gpa,
        .endpoints = endpoints,
    };

    const address = try std.Io.net.IpAddress.parse(host, port);
    var server = try address.listen(init.io, .{ .reuse_address = true });
    defer server.deinit(init.io);
    std.debug.print("backend listening on {s}:{d}\n", .{ host, port });

    while (true) {
        const stream = server.accept(init.io) catch |err| {
            std.debug.print("accept failed: {s}\n", .{@errorName(err)});
            continue;
        };
        // A chat task can call the backend again to run a tool binary.
        // That nested request needs its own connection while the chat request is still open.
        const job = backend.gpa.create(Job) catch |err| {
            std.debug.print("request failed: {s}\n", .{@errorName(err)});
            stream.close(init.io);
            continue;
        };
        job.* = .{ .backend = backend, .stream = stream };
        const thread = std.Thread.spawn(.{}, Job.run, .{job}) catch {
            Job.run(job);
            continue;
        };
        thread.detach();
    }
}

const Job = struct {
    backend: Backend,
    stream: std.Io.net.Stream,

    fn run(job: *Job) void {
        defer job.backend.gpa.destroy(job);
        defer job.stream.close(job.backend.io);
        serve(job.backend, job.stream) catch |err| {
            std.debug.print("request failed: {s}\n", .{@errorName(err)});
        };
    }
};

fn serve(backend: Backend, stream: std.Io.net.Stream) !void {
    var recv_buffer: [16 * 1024]u8 = undefined;
    var send_buffer: [16 * 1024]u8 = undefined;
    var conn_reader = stream.reader(backend.io, &recv_buffer);
    var conn_writer = stream.writer(backend.io, &send_buffer);
    var http_server = std.http.Server.init(&conn_reader.interface, &conn_writer.interface);

    // One request per connection. After a POST body is consumed the reader is
    // ready again, so a keep-alive loop would wait for another request while
    // the middleware is waiting for this connection to close.
    var request = http_server.receiveHead() catch return;
    try handle(backend, &request);
}

fn handle(backend: Backend, request: *std.http.Server.Request) !void {
    const target = request.head.target;
    if (request.head.method == .GET and std.mem.eql(u8, target, "/health")) {
        try request.respond("ok\n", .{ .keep_alive = false, .extra_headers = &.{.{ .name = "content-type", .value = "text/plain" }} });
        return;
    }
    if (request.head.method == .GET and std.mem.eql(u8, target, "/tasks")) {
        const body = try tasksJson(backend);
        defer backend.gpa.free(body);
        try request.respond(body, .{ .keep_alive = false, .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }} });
        return;
    }
    if (request.head.method == .POST and std.mem.startsWith(u8, target, "/tasks/")) {
        const task_id = target["/tasks/".len..];
        if (!validId(task_id)) {
            try request.respond("invalid task id\n", .{ .status = .bad_request, .keep_alive = false });
            return;
        }
        // readerExpectContinue invalidates strings inside the request head.
        var id_buf: [80]u8 = undefined;
        @memcpy(id_buf[0..task_id.len], task_id);
        const id = id_buf[0..task_id.len];
        var body_buffer: [4096]u8 = undefined;
        const reader = try request.readerExpectContinue(&body_buffer);
        const payload = reader.allocRemaining(backend.gpa, .limited(160 * 1024 * 1024)) catch {
            try request.respond("request body too large\n", .{ .status = .payload_too_large, .keep_alive = false });
            return;
        };
        defer backend.gpa.free(payload);
        if (wantsStream(payload)) {
            backend.runStreaming(id, payload, request) catch |err| {
                const message = try std.fmt.allocPrint(backend.gpa, "{s}\n", .{@errorName(err)});
                defer backend.gpa.free(message);
                try request.respond(message, .{ .status = .bad_gateway, .keep_alive = false });
            };
            return;
        }
        const output = backend.run(id, payload) catch |err| {
            const message = try std.fmt.allocPrint(backend.gpa, "{s}\n", .{@errorName(err)});
            defer backend.gpa.free(message);
            try request.respond(message, .{ .status = .bad_gateway, .keep_alive = false });
            return;
        };
        defer backend.gpa.free(output.body);
        try request.respond(output.body, .{
            .status = if (output.ok) .ok else .bad_gateway,
            .keep_alive = false,
            .extra_headers = &.{.{
                .name = "content-type",
                .value = if (output.ok) "application/octet-stream" else "application/json",
            }},
        });
        return;
    }
    try request.respond("not found\n", .{ .status = .not_found, .keep_alive = false });
}

fn tasksJson(backend: Backend) ![]u8 {
    const tasks = try backend.listTasks();
    defer {
        for (tasks) |task| freeTask(backend.gpa, task);
        backend.gpa.free(tasks);
    }

    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(backend.gpa);
    try out.append(backend.gpa, '[');
    for (tasks, 0..) |task, index| {
        if (index != 0) try out.append(backend.gpa, ',');
        try out.appendSlice(backend.gpa, "{\"id\":");
        try appendJsonString(&out, backend.gpa, task.id);
        try out.appendSlice(backend.gpa, ",\"name\":");
        try appendJsonString(&out, backend.gpa, task.name);
        try out.appendSlice(backend.gpa, ",\"binary\":");
        try appendJsonString(&out, backend.gpa, task.binary);
        try out.appendSlice(backend.gpa, ",\"schema\":");
        try out.appendSlice(backend.gpa, task.schema);
        try out.append(backend.gpa, '}');
    }
    try out.append(backend.gpa, ']');
    return out.toOwnedSlice(backend.gpa);
}

fn appendJsonString(out: *std.ArrayList(u8), gpa: std.mem.Allocator, value: []const u8) !void {
    var allocating: std.Io.Writer.Allocating = .init(gpa);
    defer allocating.deinit();
    try std.json.Stringify.encodeJsonString(value, .{}, &allocating.writer);
    try out.appendSlice(gpa, allocating.written());
}

const StderrRead = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    file: ?std.Io.File,
    text: []u8,

    fn run(job: *StderrRead) void {
        const file = job.file orelse return;
        var buffer: [4096]u8 = undefined;
        var reader = file.readerStreaming(job.io, &buffer);
        job.text = reader.interface.allocRemaining(job.gpa, .limited(64 * 1024)) catch &.{};
    }
};

fn wantsStream(payload: []const u8) bool {
    if (std.mem.indexOf(u8, payload, "SendStreamingMessage") != null) return true;
    return std.mem.indexOf(u8, payload, "\"stream\":true") != null or std.mem.indexOf(u8, payload, "\"stream\": true") != null;
}

fn validId(id: []const u8) bool {
    if (id.len == 0 or id.len > 80) return false;
    for (id) |byte| {
        const ok = std.ascii.isAlphanumeric(byte) or byte == '-' or byte == '_';
        if (!ok) return false;
    }
    return true;
}
