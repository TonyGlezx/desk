//! Endpoint folders. Archive moves a folder out of the live list. Delete removes it.

const std = @import("std");

const App = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    endpoints: []const u8,
    archive: []const u8,
};

const Entry = struct {
    id: []const u8,
    name: []const u8,
};

pub fn main(init: std.process.Init) !void {
    const data = init.environ_map.get("DESK_DATA") orelse "data";
    const archive = try std.fs.path.join(init.gpa, &.{ data, "archive", "endpoints" });
    defer init.gpa.free(archive);
    const app: App = .{
        .io = init.io,
        .gpa = init.gpa,
        .endpoints = init.environ_map.get("DESK_ENDPOINTS") orelse "endpoints",
        .archive = archive,
    };

    var stdin_buffer: [4096]u8 = undefined;
    var stdin_reader = std.Io.File.stdin().readerStreaming(app.io, &stdin_buffer);
    const input = try stdin_reader.interface.allocRemaining(app.gpa, .limited(1024 * 1024));
    defer app.gpa.free(input);
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, input, .{}) catch {
        try fail(app, "request body must be JSON");
        return;
    };
    defer parsed.deinit();

    const action = stringField(parsed.value, "action") orelse "list";
    if (std.mem.eql(u8, action, "list")) {
        try listEndpoints(app);
        return;
    }
    const id = stringField(parsed.value, "id") orelse {
        try fail(app, "id is required");
        return;
    };
    if (!validId(id)) {
        try fail(app, "invalid endpoint id");
        return;
    }
    if (std.mem.eql(u8, action, "archive")) {
        try moveEndpoint(app, id, true);
        return;
    }
    if (std.mem.eql(u8, action, "restore")) {
        try moveEndpoint(app, id, false);
        return;
    }
    if (std.mem.eql(u8, action, "delete")) {
        try removeEndpoint(app, id, false);
        return;
    }
    if (std.mem.eql(u8, action, "delete_archived")) {
        try removeEndpoint(app, id, true);
        return;
    }
    try fail(app, "unknown action");
}

fn listEndpoints(app: App) !void {
    var live: std.ArrayList(Entry) = .empty;
    defer live.deinit(app.gpa);
    var archived: std.ArrayList(Entry) = .empty;
    defer archived.deinit(app.gpa);
    try collect(app, app.endpoints, &live);
    try collect(app, app.archive, &archived);
    std.mem.sort(Entry, live.items, {}, less);
    std.mem.sort(Entry, archived.items, {}, less);
    try writeJson(app, .{ .endpoints = live.items, .archived = archived.items });
}

fn moveEndpoint(app: App, id: []const u8, to_archive: bool) !void {
    if (std.mem.eql(u8, id, "manage")) {
        try fail(app, "the manage endpoint stays so this list keeps working");
        return;
    }
    const from_root = if (to_archive) app.endpoints else app.archive;
    const to_root = if (to_archive) app.archive else app.endpoints;
    const from = try std.fs.path.join(app.gpa, &.{ from_root, id });
    defer app.gpa.free(from);
    const to = try std.fs.path.join(app.gpa, &.{ to_root, id });
    defer app.gpa.free(to);
    if (!exists(app, from)) {
        try fail(app, if (to_archive) "endpoint is not registered" else "endpoint is not archived");
        return;
    }
    if (exists(app, to)) {
        try fail(app, if (to_archive) "endpoint is already archived" else "endpoint is already active");
        return;
    }
    if (to_archive) try dropTools(app, id);
    try std.Io.Dir.cwd().createDirPath(app.io, to_root);
    std.Io.Dir.cwd().rename(from, std.Io.Dir.cwd(), to, app.io) catch |err| switch (err) {
        error.FileNotFound => {
            try fail(app, "endpoint is not registered");
            return;
        },
        else => return err,
    };
    try listEndpoints(app);
}

fn removeEndpoint(app: App, id: []const u8, archived: bool) !void {
    if (!archived and std.mem.eql(u8, id, "manage")) {
        try fail(app, "the manage endpoint stays so this list keeps working");
        return;
    }
    const root = if (archived) app.archive else app.endpoints;
    const path = try std.fs.path.join(app.gpa, &.{ root, id });
    defer app.gpa.free(path);
    if (!exists(app, path)) {
        try fail(app, if (archived) "endpoint is not archived" else "endpoint is not registered");
        return;
    }
    if (!archived) try dropTools(app, id);
    try std.Io.Dir.cwd().deleteTree(app.io, path);
    try listEndpoints(app);
}

fn collect(app: App, root: []const u8, out: *std.ArrayList(Entry)) !void {
    var dir = std.Io.Dir.cwd().openDir(app.io, root, .{ .iterate = true }) catch |err| switch (err) {
        error.FileNotFound => return,
        else => return err,
    };
    defer dir.close(app.io);
    var iterator = dir.iterate();
    while (try iterator.next(app.io)) |entry| {
        if (entry.kind != .directory) continue;
        if (!validId(entry.name)) continue;
        const id = try app.gpa.dupe(u8, entry.name);
        const name = readName(app, root, id) catch {
            app.gpa.free(id);
            continue;
        };
        try out.append(app.gpa, .{ .id = id, .name = name });
    }
}

fn readName(app: App, root: []const u8, id: []const u8) ![]u8 {
    const path = try std.fs.path.join(app.gpa, &.{ root, id, "manifest.json" });
    defer app.gpa.free(path);
    const bytes = try std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(1024 * 1024));
    defer app.gpa.free(bytes);
    const parsed = try std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{});
    defer parsed.deinit();
    const name = stringField(parsed.value, "name") orelse id;
    return app.gpa.dupe(u8, name);
}

fn dropTools(app: App, id: []const u8) !void {
    const path = try std.fs.path.join(app.gpa, &.{ app.endpoints, "chat", "tools.json" });
    defer app.gpa.free(path);
    const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(1024 * 1024)) catch |err| switch (err) {
        error.FileNotFound => return,
        else => return err,
    };
    defer app.gpa.free(bytes);
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{ .allocate = .alloc_always }) catch return;
    defer parsed.deinit();
    if (parsed.value != .array) return;
    var next = std.json.Array.init(app.gpa);
    defer next.deinit();
    for (parsed.value.array.items) |tool| {
        if (tool == .object) {
            const endpoint = stringField(tool, "endpoint") orelse stringField(tool, "name") orelse "";
            const name = stringField(tool, "name") orelse "";
            if (std.mem.eql(u8, endpoint, id) or std.mem.eql(u8, name, id)) continue;
        }
        try next.append(tool);
    }
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try std.json.Stringify.value(std.json.Value{ .array = next }, .{}, &out.writer);
    try out.writer.writeByte('\n');
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = path, .data = out.written() });
}

fn exists(app: App, path: []const u8) bool {
    std.Io.Dir.cwd().access(app.io, path, .{}) catch return false;
    return true;
}

fn less(_: void, left: Entry, right: Entry) bool {
    return std.mem.order(u8, left.id, right.id) == .lt;
}

fn validId(id: []const u8) bool {
    if (id.len == 0 or id.len > 80) return false;
    for (id) |byte| {
        if (!(std.ascii.isAlphanumeric(byte) or byte == '-' or byte == '_')) return false;
    }
    return true;
}

fn stringField(value: std.json.Value, key: []const u8) ?[]const u8 {
    if (value != .object) return null;
    const field = value.object.get(key) orelse return null;
    return if (field == .string) field.string else null;
}

fn fail(app: App, message: []const u8) !void {
    try writeJson(app, .{ .@"error" = message });
    std.process.exit(1);
}

fn writeJson(app: App, value: anytype) !void {
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try std.json.Stringify.value(value, .{}, &out.writer);
    try out.writer.writeByte('\n');
    var stdout_buffer: [4096]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(app.io, &stdout_buffer);
    try stdout.interface.writeAll(out.written());
    try stdout.interface.flush();
}
