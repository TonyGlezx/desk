//! History endpoint. Zig binary. It keeps the chat transcript on disk so a
//! reload can restore messages and media references.

const std = @import("std");

const App = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    data_root: []const u8,
};

pub fn main(init: std.process.Init) !void {
    const app: App = .{
        .io = init.io,
        .gpa = init.gpa,
        .data_root = init.environ_map.get("DESK_DATA") orelse "data",
    };

    var stdin_buffer: [4096]u8 = undefined;
    var stdin_reader = std.Io.File.stdin().readerStreaming(app.io, &stdin_buffer);
    const input = try stdin_reader.interface.allocRemaining(app.gpa, .limited(8 * 1024 * 1024));
    defer app.gpa.free(input);

    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, input, .{}) catch {
        try fail(app, "request body must be JSON");
        return;
    };
    defer parsed.deinit();

    const action = stringField(parsed.value, "action") orelse "load";
    if (std.mem.eql(u8, action, "load")) {
        try loadHistory(app);
        return;
    }
    if (std.mem.eql(u8, action, "save")) {
        try saveHistory(app, parsed.value);
        return;
    }
    if (std.mem.eql(u8, action, "clear")) {
        try clearHistory(app);
        return;
    }
    try fail(app, "unknown action");
}

fn loadHistory(app: App) !void {
    const path = try historyPath(app);
    defer app.gpa.free(path);
    const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(8 * 1024 * 1024)) catch |err| switch (err) {
        error.FileNotFound => {
            try writeStdout(app, "{\"messages\":[]}\n");
            return;
        },
        else => return err,
    };
    defer app.gpa.free(bytes);
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{}) catch {
        try fail(app, "history file is invalid");
        return;
    };
    defer parsed.deinit();
    const messages = objectField(parsed.value, "messages") orelse {
        try fail(app, "history file has no messages");
        return;
    };
    if (messages != .array) {
        try fail(app, "history messages must be an array");
        return;
    }
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("{\"messages\":");
    try std.json.Stringify.value(messages, .{}, &out.writer);
    try out.writer.writeAll("}\n");
    try writeStdout(app, out.written());
}

fn saveHistory(app: App, request: std.json.Value) !void {
    const messages = objectField(request, "messages") orelse {
        try fail(app, "messages are required");
        return;
    };
    if (messages != .array) {
        try fail(app, "messages must be an array");
        return;
    }
    try ensureStore(app);
    const path = try historyPath(app);
    defer app.gpa.free(path);
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("{\"messages\":");
    try std.json.Stringify.value(messages, .{}, &out.writer);
    try out.writer.writeAll("}\n");
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = path, .data = out.written() });
    try writeJson(app, .{ .ok = true, .count = messages.array.items.len });
}

fn clearHistory(app: App) !void {
    try ensureStore(app);
    const path = try historyPath(app);
    defer app.gpa.free(path);
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = path, .data = "{\"messages\":[]}\n" });
    try writeJson(app, .{ .ok = true, .count = 0 });
}

fn ensureStore(app: App) !void {
    const chat_dir = try std.fs.path.join(app.gpa, &.{ app.data_root, "chat" });
    defer app.gpa.free(chat_dir);
    try std.Io.Dir.cwd().createDirPath(app.io, chat_dir);
}

fn historyPath(app: App) ![]u8 {
    return std.fs.path.join(app.gpa, &.{ app.data_root, "chat", "history.json" });
}

fn stringField(value: std.json.Value, key: []const u8) ?[]const u8 {
    if (value != .object) return null;
    const field = value.object.get(key) orelse return null;
    if (field != .string) return null;
    return field.string;
}

fn objectField(value: std.json.Value, key: []const u8) ?std.json.Value {
    if (value != .object) return null;
    return value.object.get(key);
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
    try writeStdout(app, out.written());
}

fn writeStdout(app: App, bytes: []const u8) !void {
    var stdout_buffer: [4096]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(app.io, &stdout_buffer);
    try stdout.interface.writeAll(bytes);
    try stdout.interface.flush();
}
