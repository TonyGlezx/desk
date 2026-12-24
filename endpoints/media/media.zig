//! Media endpoint. Zig binary. It stores any uploaded file on disk
//! and returns a local path the chat, infer, and MarkItDown endpoints can reuse.

const std = @import("std");

const max_decoded = 75 * 1024 * 1024;
const max_preview = 4 * 1024 * 1024;
const max_body = 160 * 1024 * 1024;

const App = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    data_root: []const u8,
};

const Stored = struct {
    id: []const u8,
    kind: []const u8,
    mime: []const u8,
    filename: []const u8,
    path: []const u8,
    size: usize,
};

pub fn main(init: std.process.Init) !void {
    const app: App = .{
        .io = init.io,
        .gpa = init.gpa,
        .data_root = init.environ_map.get("DESK_DATA") orelse "data",
    };

    var stdin_buffer: [4096]u8 = undefined;
    var stdin_reader = std.Io.File.stdin().readerStreaming(app.io, &stdin_buffer);
    const input = try stdin_reader.interface.allocRemaining(app.gpa, .limited(max_body));
    defer app.gpa.free(input);

    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, input, .{}) catch {
        try fail(app, "request body must be JSON");
        return;
    };
    defer parsed.deinit();

    const action = stringField(parsed.value, "action") orelse "upload";
    if (std.mem.eql(u8, action, "upload")) {
        try upload(app, parsed.value);
        return;
    }
    if (std.mem.eql(u8, action, "get")) {
        try getMedia(app, parsed.value);
        return;
    }
    try fail(app, "unknown action");
}

fn upload(app: App, request: std.json.Value) !void {
    const filename = stringField(request, "filename") orelse "upload";
    const mime = stringField(request, "mime") orelse "";
    const data = stringField(request, "data") orelse {
        try fail(app, "data is required");
        return;
    };
    const kind = classify(mime, filename);

    const payload = stripDataUrl(data);
    const decoder = std.base64.standard.decoderWithIgnore(" \n\r\t");
    const upper = decoder.calcSizeUpperBound(payload.len);
    const decoded = try app.gpa.alloc(u8, upper);
    defer app.gpa.free(decoded);
    const size = decoder.decode(decoded, payload) catch {
        try fail(app, "data must be base64");
        return;
    };
    if (size == 0) {
        try fail(app, "upload is empty");
        return;
    }
    if (size > max_decoded) {
        try fail(app, "upload is larger than 75 MiB");
        return;
    }

    try ensureStore(app);
    var id_bytes: [16]u8 = undefined;
    try app.io.randomSecure(&id_bytes);
    var id: [32]u8 = undefined;
    const hex = "0123456789abcdef";
    for (id_bytes, 0..) |byte, index| {
        id[index * 2] = hex[byte >> 4];
        id[index * 2 + 1] = hex[byte & 0x0f];
    }

    const bin_name = try std.fmt.allocPrint(app.gpa, "{s}.bin", .{id});
    defer app.gpa.free(bin_name);
    const meta_name = try std.fmt.allocPrint(app.gpa, "{s}.json", .{id});
    defer app.gpa.free(meta_name);
    const bin_rel = try std.fs.path.join(app.gpa, &.{ app.data_root, "media", bin_name });
    defer app.gpa.free(bin_rel);
    const meta_rel = try std.fs.path.join(app.gpa, &.{ app.data_root, "media", meta_name });
    defer app.gpa.free(meta_rel);
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = bin_rel, .data = decoded[0..size] });
    const abs_path = try absolutePath(app, bin_rel);
    defer app.gpa.free(abs_path);

    const stored: Stored = .{
        .id = &id,
        .kind = kind,
        .mime = if (mime.len == 0) defaultMime(kind) else mime,
        .filename = filename,
        .path = abs_path,
        .size = size,
    };
    var meta: std.Io.Writer.Allocating = .init(app.gpa);
    defer meta.deinit();
    try std.json.Stringify.value(stored, .{}, &meta.writer);
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = meta_rel, .data = meta.written() });
    try writeJson(app, stored);
}

fn getMedia(app: App, request: std.json.Value) !void {
    const id = stringField(request, "id") orelse {
        try fail(app, "id is required");
        return;
    };
    if (!validId(id)) {
        try fail(app, "invalid media id");
        return;
    }

    const meta_name = try std.fmt.allocPrint(app.gpa, "{s}.json", .{id});
    defer app.gpa.free(meta_name);
    const bin_name = try std.fmt.allocPrint(app.gpa, "{s}.bin", .{id});
    defer app.gpa.free(bin_name);
    const meta_rel = try std.fs.path.join(app.gpa, &.{ app.data_root, "media", meta_name });
    defer app.gpa.free(meta_rel);
    const bin_rel = try std.fs.path.join(app.gpa, &.{ app.data_root, "media", bin_name });
    defer app.gpa.free(bin_rel);

    const meta_bytes = std.Io.Dir.cwd().readFileAlloc(app.io, meta_rel, app.gpa, .limited(64 * 1024)) catch {
        try fail(app, "media not found");
        return;
    };
    defer app.gpa.free(meta_bytes);
    const parsed = std.json.parseFromSlice(Stored, app.gpa, meta_bytes, .{ .allocate = .alloc_always }) catch {
        try fail(app, "media metadata is invalid");
        return;
    };
    defer parsed.deinit();

    var encoded_storage: ?[]u8 = null;
    defer if (encoded_storage) |encoded| app.gpa.free(encoded);
    var data: []const u8 = "";
    if (parsed.value.size <= max_preview) {
        const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, bin_rel, app.gpa, .limited(max_decoded)) catch {
            try fail(app, "media file is missing");
            return;
        };
        defer app.gpa.free(bytes);
        const encoder = &std.base64.standard.Encoder;
        const encoded = try app.gpa.alloc(u8, encoder.calcSize(bytes.len));
        encoded_storage = encoded;
        data = encoder.encode(encoded, bytes);
    }

    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("{\"id\":");
    try std.json.Stringify.encodeJsonString(parsed.value.id, .{}, &out.writer);
    try out.writer.writeAll(",\"kind\":");
    try std.json.Stringify.encodeJsonString(parsed.value.kind, .{}, &out.writer);
    try out.writer.writeAll(",\"mime\":");
    try std.json.Stringify.encodeJsonString(parsed.value.mime, .{}, &out.writer);
    try out.writer.writeAll(",\"filename\":");
    try std.json.Stringify.encodeJsonString(parsed.value.filename, .{}, &out.writer);
    try out.writer.writeAll(",\"path\":");
    try std.json.Stringify.encodeJsonString(parsed.value.path, .{}, &out.writer);
    try out.writer.print(",\"size\":{d},\"data\":", .{parsed.value.size});
    try std.json.Stringify.encodeJsonString(data, .{}, &out.writer);
    try out.writer.writeAll("}\n");
    try writeStdout(app, out.written());
}

fn ensureStore(app: App) !void {
    const media_dir = try std.fs.path.join(app.gpa, &.{ app.data_root, "media" });
    defer app.gpa.free(media_dir);
    try std.Io.Dir.cwd().createDirPath(app.io, media_dir);
}

fn absolutePath(app: App, relative: []const u8) ![]u8 {
    if (relative.len > 0 and relative[0] == '/') return app.gpa.dupe(u8, relative);
    const resolved = try std.Io.Dir.cwd().realPathFileAlloc(app.io, relative, app.gpa);
    defer app.gpa.free(resolved);
    return app.gpa.dupe(u8, resolved);
}

fn classify(mime: []const u8, filename: []const u8) []const u8 {
    if (isVideo(mime, filename)) return "video";
    if (startsWithIgnoreCase(mime, "image/") or hasExt(filename, &.{ ".png", ".jpg", ".jpeg", ".webp", ".gif" })) {
        return "image";
    }
    if (startsWithIgnoreCase(mime, "audio/") or hasExt(filename, &.{ ".wav", ".mp3", ".ogg", ".flac", ".aac", ".m4a", ".webm" })) {
        return "audio";
    }
    return "file";
}

fn isVideo(mime: []const u8, filename: []const u8) bool {
    return startsWithIgnoreCase(mime, "video/") or hasExt(filename, &.{ ".mp4", ".mov", ".mkv", ".avi" });
}

fn defaultMime(kind: []const u8) []const u8 {
    if (std.mem.eql(u8, kind, "audio")) return "audio/wav";
    if (std.mem.eql(u8, kind, "image")) return "image/png";
    if (std.mem.eql(u8, kind, "video")) return "video/mp4";
    return "application/octet-stream";
}

fn stripDataUrl(data: []const u8) []const u8 {
    if (!std.mem.startsWith(u8, data, "data:")) return data;
    const comma = std.mem.indexOfScalar(u8, data, ',') orelse return data;
    return data[comma + 1 ..];
}

fn validId(id: []const u8) bool {
    if (id.len != 32) return false;
    for (id) |byte| {
        if (!std.ascii.isHex(byte) or std.ascii.isUpper(byte)) return false;
    }
    return true;
}

fn hasExt(filename: []const u8, exts: []const []const u8) bool {
    for (exts) |ext| {
        if (filename.len >= ext.len and std.ascii.eqlIgnoreCase(filename[filename.len - ext.len ..], ext)) return true;
    }
    return false;
}

fn startsWithIgnoreCase(value: []const u8, prefix: []const u8) bool {
    return value.len >= prefix.len and std.ascii.eqlIgnoreCase(value[0..prefix.len], prefix);
}

fn stringField(value: std.json.Value, key: []const u8) ?[]const u8 {
    if (value != .object) return null;
    const field = value.object.get(key) orelse return null;
    if (field != .string) return null;
    return field.string;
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
