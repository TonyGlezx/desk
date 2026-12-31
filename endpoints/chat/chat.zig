//! Chat endpoint. Zig binary. It talks to the local model and uses a shim
//! to register tools. A tool is another endpoint binary, run by the backend.

const std = @import("std");

const Tool = struct {
    name: []const u8,
    endpoint: []const u8,
    description: []const u8,
    parameters: std.json.Value,
    archived: bool = false,
};

const App = struct {
    io: std.Io,
    gpa: std.mem.Allocator,
    endpoints: []const u8,
    model: []const u8,
    skills: []const u8,
    models: []const u8,
    backend_port: u16,
};

pub fn main(init: std.process.Init) !void {
    const app: App = .{
        .io = init.io,
        .gpa = init.gpa,
        .endpoints = init.environ_map.get("DESK_ENDPOINTS") orelse "endpoints",
        .model = init.environ_map.get("DESK_CHAT_MODEL") orelse "gemma4",
        .skills = init.environ_map.get("DESK_SKILLS") orelse "skills",
        .models = init.environ_map.get("DESK_MODELS") orelse "models",
        .backend_port = std.fmt.parseInt(u16, init.environ_map.get("DESK_BACKEND_PORT") orelse "8787", 10) catch 8787,
    };

    var stdin_buffer: [4096]u8 = undefined;
    var stdin_reader = std.Io.File.stdin().readerStreaming(app.io, &stdin_buffer);
    const input = try stdin_reader.interface.allocRemaining(app.gpa, .limited(160 * 1024 * 1024));
    defer app.gpa.free(input);

    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, input, .{}) catch {
        try fail(app, "request body must be JSON");
        return;
    };
    defer parsed.deinit();

    const action = stringField(parsed.value, "action") orelse "chat";
    if (std.mem.eql(u8, action, "register")) {
        try registerTool(app, parsed.value);
        return;
    }
    if (std.mem.eql(u8, action, "remove")) {
        try removeTool(app, parsed.value);
        return;
    }
    if (std.mem.eql(u8, action, "archive")) {
        try setArchived(app, parsed.value, true);
        return;
    }
    if (std.mem.eql(u8, action, "restore")) {
        try setArchived(app, parsed.value, false);
        return;
    }
    if (std.mem.eql(u8, action, "tools")) {
        try listTools(app);
        return;
    }
    if (std.mem.eql(u8, action, "chat")) {
        try chat(app, parsed.value);
        return;
    }
    try fail(app, "unknown action");
}

fn registerTool(app: App, request: std.json.Value) !void {
    const name = stringField(request, "name") orelse {
        try fail(app, "name is required");
        return;
    };
    const endpoint = stringField(request, "endpoint") orelse name;
    const description = stringField(request, "description") orelse "Run this endpoint binary";
    if (!validId(name) or !validId(endpoint)) {
        try fail(app, "invalid tool or endpoint id");
        return;
    }
    if (!try endpointReady(app, endpoint)) {
        try fail(app, "endpoint manifest schema is missing or invalid");
        return;
    }

    const sent_parameters = objectField(request, "parameters");
    const sent_archived = boolField(request, "archived");
    const previous = stringField(request, "previous");
    var tools = try loadTools(app);
    defer tools.deinit();

    var manifest_schema: ?std.json.Parsed(std.json.Value) = null;
    defer if (manifest_schema) |parsed| parsed.deinit();
    var raw_parameters = sent_parameters;
    var archived = sent_archived orelse false;
    if (previous) |old_name| {
        if (!validId(old_name)) {
            try fail(app, "invalid tool id");
            return;
        }
        const existing = findTool(tools.value, old_name) orelse {
            try fail(app, "tool is not registered");
            return;
        };
        if (raw_parameters == null) raw_parameters = existing.parameters;
        if (sent_archived == null) archived = existing.archived;
        if (!std.mem.eql(u8, old_name, name)) {
            if (findTool(tools.value, name) != null) {
                try fail(app, "tool name is already registered");
                return;
            }
        }
    }

    if (raw_parameters == null and previous == null) {
        manifest_schema = loadManifestSchema(app, endpoint) catch {
            try fail(app, "endpoint manifest schema is missing or invalid");
            return;
        };
        raw_parameters = manifest_schema.?.value.object.get("schema");
    }

    const parameters = forModel(app, raw_parameters orelse {
        try fail(app, "schema must declare method, parameters, or payload");
        return;
    }) catch {
        try fail(app, "schema must declare method, parameters, or payload");
        return;
    };

    var next: std.ArrayList(Tool) = .empty;
    defer next.deinit(app.gpa);
    var replaced = false;
    for (tools.value) |tool| {
        if (previous) |old_name| {
            if (std.mem.eql(u8, tool.name, old_name)) continue;
        }
        if (std.mem.eql(u8, tool.name, name)) {
            try next.append(app.gpa, .{
                .name = name,
                .endpoint = endpoint,
                .description = description,
                .parameters = parameters,
                .archived = archived,
            });
            replaced = true;
        } else {
            try next.append(app.gpa, tool);
        }
    }
    if (!replaced) {
        try next.append(app.gpa, .{
            .name = name,
            .endpoint = endpoint,
            .description = description,
            .parameters = parameters,
            .archived = archived,
        });
    }
    try saveTools(app, next.items);
    try listTools(app);
}

fn removeTool(app: App, request: std.json.Value) !void {
    const name = stringField(request, "name") orelse {
        try fail(app, "name is required");
        return;
    };
    if (!validId(name)) {
        try fail(app, "invalid tool id");
        return;
    }
    var tools = try loadTools(app);
    defer tools.deinit();
    var next: std.ArrayList(Tool) = .empty;
    defer next.deinit(app.gpa);
    var removed = false;
    for (tools.value) |tool| {
        if (std.mem.eql(u8, tool.name, name)) {
            removed = true;
            continue;
        }
        try next.append(app.gpa, tool);
    }
    if (!removed) {
        try fail(app, "tool is not registered");
        return;
    }
    try saveTools(app, next.items);
    try listTools(app);
}

fn setArchived(app: App, request: std.json.Value, archived: bool) !void {
    const name = stringField(request, "name") orelse {
        try fail(app, "name is required");
        return;
    };
    if (!validId(name)) {
        try fail(app, "invalid tool id");
        return;
    }
    var tools = try loadTools(app);
    defer tools.deinit();
    var next: std.ArrayList(Tool) = .empty;
    defer next.deinit(app.gpa);
    var found = false;
    for (tools.value) |tool| {
        if (std.mem.eql(u8, tool.name, name)) {
            var updated = tool;
            updated.archived = archived;
            try next.append(app.gpa, updated);
            found = true;
        } else {
            try next.append(app.gpa, tool);
        }
    }
    if (!found) {
        try fail(app, "tool is not registered");
        return;
    }
    try saveTools(app, next.items);
    try listTools(app);
}

fn listTools(app: App) !void {
    var tools = try loadTools(app);
    defer tools.deinit();
    try writeJson(app, .{ .tools = tools.value });
}

fn chat(app: App, request: std.json.Value) !void {
    const messages_value = objectField(request, "messages") orelse {
        try fail(app, "messages are required");
        return;
    };
    if (messages_value != .array) {
        try fail(app, "messages must be an array");
        return;
    }
    for (messages_value.array.items) |item| {
        if (item != .object or stringField(item, "role") == null) {
            try fail(app, "each message must be an object with a role");
            return;
        }
    }

    const stack = try toolStack(app, request);
    defer app.gpa.free(stack);
    var tools = try loadTools(app);
    defer tools.deinit();

    var messages = try withSystemMessage(app, messages_value, tools.value);
    defer app.gpa.free(messages);

    var used: std.Io.Writer.Allocating = .init(app.gpa);
    defer used.deinit();
    try used.writer.writeByte('[');
    var used_count: usize = 0;
    var last_result: []u8 = &.{};
    defer if (last_result.len != 0) app.gpa.free(last_result);

    const stream = boolField(request, "stream") orelse false;
    var round: usize = 0;
    while (round < 4) : (round += 1) {
        const available = try availableTools(app, tools.value, stack);
        defer app.gpa.free(available);
        const active_tools = if (messagesHaveMedia(messages)) &[_]Tool{} else available;
        const response_text = try askModel(app, messages, active_tools, stream);
        defer app.gpa.free(response_text);
        const response = std.json.parseFromSlice(std.json.Value, app.gpa, response_text, .{}) catch {
            try fail(app, "local model returned invalid JSON");
            return;
        };
        defer response.deinit();

        const message = objectField(response.value, "message") orelse {
            if (stringField(response.value, "error")) |model_error| {
                try fail(app, model_error);
                return;
            }
            try fail(app, "local model response had no message");
            return;
        };
        const direct_calls = objectField(message, "tool_calls");
        const recovered_json = if (direct_calls == null or direct_calls.? != .array or direct_calls.?.array.items.len == 0)
            try recoverToolCalls(app, stringField(message, "content") orelse "")
        else
            null;
        defer if (recovered_json) |json| app.gpa.free(json);
        const recovered_calls: ?std.json.Parsed(std.json.Value) = if (recovered_json) |json|
            std.json.parseFromSlice(std.json.Value, app.gpa, json, .{}) catch null
        else
            null;
        defer if (recovered_calls) |parsed_calls| parsed_calls.deinit();
        const calls: ?std.json.Value = if (direct_calls != null and direct_calls.? == .array and direct_calls.?.array.items.len != 0)
            direct_calls
        else if (recovered_calls) |parsed_calls|
            parsed_calls.value
        else
            null;
        if (calls == null or calls.? != .array or calls.?.array.items.len == 0) {
            var reply = stringField(message, "content") orelse "";
            var tool_reply_json: ?std.json.Parsed(std.json.Value) = null;
            defer if (tool_reply_json) |parsed_reply| parsed_reply.deinit();
            if (reply.len == 0 and last_result.len != 0) {
                tool_reply_json = std.json.parseFromSlice(std.json.Value, app.gpa, last_result, .{}) catch null;
                if (tool_reply_json) |parsed_reply| {
                    if (stringField(parsed_reply.value, "reply")) |tool_reply| {
                        if (tool_reply.len != 0) reply = tool_reply;
                    }
                }
            }
            try used.writer.writeByte(']');
            if (stream) {
                try writeStreamDone(app, reply, used.written());
            } else {
                try writeChat(app, reply, used.written());
            }
            return;
        }

        if (stream) try writeStreamLine(app, "{\"reset\":true}");

        if (recovered_calls != null) {
            messages = try appendRecoveredCalls(app, messages, calls.?);
        } else {
            messages = try appendMessage(app, messages, message);
        }
        for (calls.?.array.items) |call| {
            const function = objectField(call, "function") orelse continue;
            const tool_name = stringField(function, "name") orelse continue;
            const arguments = objectField(function, "arguments") orelse std.json.Value{ .object = .empty };
            const result = try runTool(app, tools.value, tool_name, arguments, stack);
            defer app.gpa.free(result);
            if (last_result.len != 0) app.gpa.free(last_result);
            last_result = try app.gpa.dupe(u8, result);
            messages = try appendToolResult(app, messages, tool_name, result);
            if (used_count != 0) try used.writer.writeByte(',');
            try used.writer.writeAll("{\"name\":");
            try std.json.Stringify.encodeJsonString(tool_name, .{}, &used.writer);
            try used.writer.writeAll(",\"result\":");
            try std.json.Stringify.encodeJsonString(result, .{}, &used.writer);
            try used.writer.writeByte('}');
            used_count += 1;
        }
    }
    try fail(app, "tool loop did not finish");
}

fn runTool(app: App, tools: []const Tool, name: []const u8, arguments: std.json.Value, stack: []const []const u8) ![]u8 {
    const tool = findTool(tools, name) orelse {
        return std.fmt.allocPrint(app.gpa, "{{\"error\":\"tool is not registered\",\"name\":\"{s}\"}}", .{name});
    };
    if (tool.archived) {
        return std.fmt.allocPrint(app.gpa, "{{\"error\":\"tool is archived\",\"name\":\"{s}\"}}", .{name});
    }
    if (stackContains(stack, tool.endpoint)) {
        return std.fmt.allocPrint(app.gpa, "{{\"error\":\"endpoint is already running\",\"endpoint\":\"{s}\",\"name\":\"{s}\"}}", .{ tool.endpoint, name });
    }
    const raw_body = try argumentBody(app, arguments);
    defer app.gpa.free(raw_body);
    const body = try withToolStack(app, raw_body, stack, tool.endpoint);
    defer app.gpa.free(body);
    const url = try std.fmt.allocPrint(app.gpa, "http://127.0.0.1:{d}/tasks/{s}", .{ app.backend_port, tool.endpoint });
    defer app.gpa.free(url);
    return post(app, url, body);
}

fn recoverToolCalls(app: App, content: []const u8) !?[]u8 {
    const marker = "<|tool_call>call:";
    if (std.mem.indexOf(u8, content, marker) == null) return null;
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeByte('[');
    var count: usize = 0;
    var rest = content;
    while (std.mem.indexOf(u8, rest, marker)) |at| {
        rest = rest[at + marker.len ..];
        const brace = std.mem.indexOfScalar(u8, rest, '{') orelse break;
        const name = std.mem.trim(u8, rest[0..brace], " \t\r\n");
        if (!validId(name)) break;
        var depth: usize = 0;
        var close: ?usize = null;
        for (rest[brace..], brace..) |byte, index| {
            if (byte == '{') depth += 1;
            if (byte == '}') {
                depth -= 1;
                if (depth == 0) {
                    close = index;
                    break;
                }
            }
        }
        const end = close orelse break;
        const arguments = try gemmaArgsToJson(app, rest[brace + 1 .. end]);
        defer app.gpa.free(arguments);
        if (count != 0) try out.writer.writeByte(',');
        try out.writer.writeAll("{\"type\":\"function\",\"function\":{\"name\":");
        try std.json.Stringify.encodeJsonString(name, .{}, &out.writer);
        try out.writer.writeAll(",\"arguments\":");
        try out.writer.writeAll(arguments);
        try out.writer.writeAll("}}");
        count += 1;
        var next = end + 1;
        const tail = "<tool_call|>";
        if (rest.len >= next + tail.len and std.mem.eql(u8, rest[next .. next + tail.len], tail)) next += tail.len;
        rest = rest[next..];
    }
    try out.writer.writeByte(']');
    if (count == 0) return null;
    return try app.gpa.dupe(u8, out.written());
}

fn gemmaArgsToJson(app: App, args: []const u8) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeByte('{');
    var start: usize = 0;
    var depth: usize = 0;
    var wrote: usize = 0;
    var index: usize = 0;
    while (index <= args.len) : (index += 1) {
        const boundary = index == args.len or (depth == 0 and args[index] == ',');
        if (!boundary and index < args.len) {
            if (args[index] == '{' or args[index] == '[') depth += 1;
            if ((args[index] == '}' or args[index] == ']') and depth > 0) depth -= 1;
            continue;
        }
        const part = std.mem.trim(u8, args[start..index], " \t\r\n");
        if (part.len != 0) {
            const colon = std.mem.indexOfScalar(u8, part, ':') orelse {
                start = index + 1;
                continue;
            };
            if (wrote != 0) try out.writer.writeByte(',');
            const key = stripGemmaToken(std.mem.trim(u8, part[0..colon], " \t\r\n"));
            const value = std.mem.trim(u8, part[colon + 1 ..], " \t\r\n");
            try std.json.Stringify.encodeJsonString(key, .{}, &out.writer);
            try out.writer.writeByte(':');
            try writeGemmaValue(&out.writer, value);
            wrote += 1;
        }
        start = index + 1;
    }
    try out.writer.writeByte('}');
    return try app.gpa.dupe(u8, out.written());
}

fn stripGemmaToken(value: []const u8) []const u8 {
    const token = "<|\"|>";
    var text = std.mem.trim(u8, value, " \t\r\n");
    if (std.mem.startsWith(u8, text, token) and std.mem.endsWith(u8, text, token) and text.len >= token.len * 2) {
        text = text[token.len .. text.len - token.len];
    }
    if (text.len >= 2 and ((text[0] == '"' and text[text.len - 1] == '"') or (text[0] == '\'' and text[text.len - 1] == '\''))) {
        text = text[1 .. text.len - 1];
    }
    return text;
}

fn writeGemmaValue(writer: *std.Io.Writer, value: []const u8) !void {
    const text = stripGemmaToken(value);
    if (std.mem.eql(u8, text, "true") or std.mem.eql(u8, text, "false") or std.mem.eql(u8, text, "null")) {
        try writer.writeAll(text);
        return;
    }
    if (text.len != 0 and (text[0] == '{' or text[0] == '[')) {
        if (std.json.parseFromSlice(std.json.Value, std.heap.page_allocator, text, .{})) |parsed| {
            defer parsed.deinit();
            try std.json.Stringify.value(parsed.value, .{}, writer);
            return;
        } else |_| {}
    }
    if (isJsonNumber(text)) {
        try writer.writeAll(text);
        return;
    }
    try std.json.Stringify.encodeJsonString(text, .{}, writer);
}

fn isJsonNumber(text: []const u8) bool {
    if (text.len == 0) return false;
    var seen_digit = false;
    for (text, 0..) |byte, index| {
        if (byte == '-' or byte == '+') {
            if (index != 0) return false;
            continue;
        }
        if (byte == '.' or byte == 'e' or byte == 'E') continue;
        if (byte >= '0' and byte <= '9') {
            seen_digit = true;
            continue;
        }
        return false;
    }
    return seen_digit;
}

fn appendRecoveredCalls(app: App, messages_json: []const u8, calls: std.json.Value) ![]u8 {
    var item: std.Io.Writer.Allocating = .init(app.gpa);
    defer item.deinit();
    try item.writer.writeAll("{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":");
    try std.json.Stringify.value(calls, .{}, &item.writer);
    try item.writer.writeByte('}');
    const parsed_item = try std.json.parseFromSlice(std.json.Value, app.gpa, item.written(), .{});
    defer parsed_item.deinit();
    return appendMessage(app, messages_json, parsed_item.value);
}

fn withToolStack(app: App, body: []const u8, stack: []const []const u8, endpoint: []const u8) ![]u8 {
    var parsed = std.json.parseFromSlice(std.json.Value, app.gpa, body, .{}) catch {
        return app.gpa.dupe(u8, body);
    };
    defer parsed.deinit();
    if (parsed.value != .object) return app.gpa.dupe(u8, body);
    var ids = std.json.Array.init(app.gpa);
    for (stack) |id| try ids.append(.{ .string = id });
    try ids.append(.{ .string = endpoint });
    try parsed.value.object.put(app.gpa, "tool_stack", .{ .array = ids });
    return std.json.Stringify.valueAlloc(app.gpa, parsed.value, .{});
}

fn modelThinking(app: App) bool {
    const path = std.fs.path.join(app.gpa, &.{ app.models, app.model, "settings.json" }) catch return true;
    defer app.gpa.free(path);
    const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(4096)) catch return true;
    defer app.gpa.free(bytes);
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{}) catch return true;
    defer parsed.deinit();
    return boolField(parsed.value, "thinking") orelse true;
}

fn askModel(app: App, messages_json: []const u8, tools: []const Tool, stream: bool) ![]u8 {
    var payload: std.Io.Writer.Allocating = .init(app.gpa);
    defer payload.deinit();
    try payload.writer.writeAll("{\"model\":");
    try std.json.Stringify.encodeJsonString(app.model, .{}, &payload.writer);
    try payload.writer.writeAll(",\"stream\":");
    try payload.writer.writeAll(if (stream) "true" else "false");
    try payload.writer.writeAll(",\"think\":");
    try payload.writer.writeAll(if (modelThinking(app)) "true" else "false");
    try payload.writer.writeAll(",\"messages\":");
    try payload.writer.writeAll(messages_json);
    try payload.writer.writeAll(",\"tools\":[");
    for (tools, 0..) |tool, index| {
        if (index != 0) try payload.writer.writeByte(',');
        try payload.writer.writeAll("{\"type\":\"function\",\"function\":{\"name\":");
        try std.json.Stringify.encodeJsonString(tool.name, .{}, &payload.writer);
        try payload.writer.writeAll(",\"description\":");
        try std.json.Stringify.encodeJsonString(tool.description, .{}, &payload.writer);
        try payload.writer.writeAll(",\"parameters\":");
        const schema = forModel(app, tool.parameters) catch tool.parameters;
        try std.json.Stringify.value(schema, .{}, &payload.writer);
        try payload.writer.writeAll("}}");
    }
    try payload.writer.writeAll("]}");

    const url = try std.fmt.allocPrint(app.gpa, "http://127.0.0.1:{d}/tasks/infer", .{app.backend_port});
    defer app.gpa.free(url);
    if (stream) return postStream(app, url, payload.written());
    return post(app, url, payload.written());
}

fn postStream(app: App, url: []const u8, body: []const u8) ![]u8 {
    var client: std.http.Client = .{ .allocator = app.gpa, .io = app.io };
    defer client.deinit();
    const uri = try std.Uri.parse(url);
    var request = try client.request(.POST, uri, .{
        .keep_alive = false,
        .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }},
    });
    defer request.deinit();
    const payload = try app.gpa.dupe(u8, body);
    defer app.gpa.free(payload);
    try request.sendBodyComplete(payload);

    var redirect_buffer: [1024]u8 = undefined;
    var response = try request.receiveHead(&redirect_buffer);
    var transfer_buffer: [4096]u8 = undefined;
    const reader = response.reader(&transfer_buffer);

    var pending: std.ArrayList(u8) = .empty;
    defer pending.deinit(app.gpa);
    var assembled: std.ArrayList(u8) = .empty;
    defer assembled.deinit(app.gpa);
    var final_line: std.ArrayList(u8) = .empty;
    errdefer final_line.deinit(app.gpa);
    var suppress = false;
    var chunk: [4096]u8 = undefined;
    while (true) {
        var slices: [1][]u8 = .{chunk[0..]};
        const n = reader.readVec(&slices) catch |err| switch (err) {
            error.EndOfStream => break,
            else => return err,
        };
        if (n == 0) continue;
        try pending.appendSlice(app.gpa, chunk[0..n]);
        while (std.mem.indexOfScalar(u8, pending.items, '\n')) |at| {
            const line = std.mem.trim(u8, pending.items[0..at], " \t\r");
            if (line.len != 0) try takeStreamLine(app, line, &assembled, &final_line, &suppress);
            const rest = pending.items[at + 1 ..];
            std.mem.copyForwards(u8, pending.items[0..rest.len], rest);
            pending.shrinkRetainingCapacity(rest.len);
        }
    }
    const tail = std.mem.trim(u8, pending.items, " \t\r\n");
    if (tail.len != 0) try takeStreamLine(app, tail, &assembled, &final_line, &suppress);
    if (final_line.items.len == 0) return error.EmptyModelStream;
    return final_line.toOwnedSlice(app.gpa);
}

fn takeStreamLine(
    app: App,
    line: []const u8,
    assembled: *std.ArrayList(u8),
    final_line: *std.ArrayList(u8),
    suppress: *bool,
) !void {
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, line, .{}) catch {
        final_line.clearRetainingCapacity();
        try final_line.appendSlice(app.gpa, line);
        return;
    };
    defer parsed.deinit();
    if (parsed.value == .object and parsed.value.object.get("delta") != null and parsed.value.object.get("message") == null and parsed.value.object.get("error") == null) {
        const delta = stringField(parsed.value, "delta") orelse "";
        try assembled.appendSlice(app.gpa, delta);
        if (!suppress.* and std.mem.indexOf(u8, assembled.items, "<|tool_call>") != null) suppress.* = true;
        if (!suppress.*) {
            var out: std.Io.Writer.Allocating = .init(app.gpa);
            defer out.deinit();
            try out.writer.writeAll("{\"delta\":");
            try std.json.Stringify.encodeJsonString(delta, .{}, &out.writer);
            try out.writer.writeByte('}');
            try writeStreamLine(app, out.written());
        }
        return;
    }
    final_line.clearRetainingCapacity();
    try final_line.appendSlice(app.gpa, line);
}

fn writeStreamLine(app: App, line: []const u8) !void {
    var stdout_buffer: [4096]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(app.io, &stdout_buffer);
    try stdout.interface.writeAll(line);
    try stdout.interface.writeByte('\n');
    try stdout.interface.flush();
}

fn writeStreamDone(app: App, reply: []const u8, tools_used: []const u8) !void {
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("{\"done\":true,\"reply\":");
    try std.json.Stringify.encodeJsonString(reply, .{}, &out.writer);
    try out.writer.writeAll(",\"model\":");
    try std.json.Stringify.encodeJsonString(app.model, .{}, &out.writer);
    try out.writer.writeAll(",\"tools_used\":");
    try out.writer.writeAll(tools_used);
    try out.writer.writeByte('}');
    try writeStreamLine(app, out.written());
}

fn post(app: App, url: []const u8, body: []const u8) ![]u8 {
    var client: std.http.Client = .{ .allocator = app.gpa, .io = app.io };
    defer client.deinit();
    var response: std.Io.Writer.Allocating = .init(app.gpa);
    errdefer response.deinit();
    const result = try client.fetch(.{
        .location = .{ .url = url },
        .method = .POST,
        .payload = body,
        .keep_alive = false,
        .response_writer = &response.writer,
        .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }},
    });
    if (result.status != .ok) {
        const text = try response.toOwnedSlice();
        return text;
    }
    return response.toOwnedSlice();
}

fn loadTools(app: App) !std.json.Parsed([]Tool) {
    const path = try std.fs.path.join(app.gpa, &.{ app.endpoints, "chat", "tools.json" });
    defer app.gpa.free(path);
    const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(1024 * 1024)) catch |err| switch (err) {
        error.FileNotFound => return std.json.parseFromSlice([]Tool, app.gpa, "[]", .{}),
        else => return err,
    };
    defer app.gpa.free(bytes);
    return std.json.parseFromSlice([]Tool, app.gpa, bytes, .{ .allocate = .alloc_always });
}

fn saveTools(app: App, tools: []const Tool) !void {
    const path = try std.fs.path.join(app.gpa, &.{ app.endpoints, "chat", "tools.json" });
    defer app.gpa.free(path);
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try std.json.Stringify.value(tools, .{}, &out.writer);
    try std.Io.Dir.cwd().writeFile(app.io, .{ .sub_path = path, .data = out.written() });
}

fn endpointReady(app: App, endpoint: []const u8) !bool {
    const parsed = loadManifestSchema(app, endpoint) catch return false;
    defer parsed.deinit();
    const binary = stringField(parsed.value, "binary") orelse "task";
    const binary_path = try std.fs.path.join(app.gpa, &.{ app.endpoints, endpoint, binary });
    defer app.gpa.free(binary_path);
    std.Io.Dir.cwd().access(app.io, binary_path, .{ .execute = true }) catch return false;
    return true;
}

fn loadManifestSchema(app: App, endpoint: []const u8) !std.json.Parsed(std.json.Value) {
    const manifest = try std.fs.path.join(app.gpa, &.{ app.endpoints, endpoint, "manifest.json" });
    defer app.gpa.free(manifest);
    const bytes = try std.Io.Dir.cwd().readFileAlloc(app.io, manifest, app.gpa, .limited(1024 * 1024));
    defer app.gpa.free(bytes);
    const parsed = try std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{ .allocate = .alloc_always });
    errdefer parsed.deinit();
    if (parsed.value != .object) return error.InvalidManifest;
    const schema = parsed.value.object.get("schema") orelse return error.InvalidManifest;
    if (!callableSchema(schema) and !manifestSchemaReady(schema)) return error.InvalidManifest;
    return parsed;
}

fn manifestSchemaReady(schema: std.json.Value) bool {
    if (schema != .object) return false;
    if (schema.object.get("type")) |kind| {
        if (kind != .string or !std.mem.eql(u8, kind.string, "object")) return false;
    }
    const properties = schemaProperties(schema) orelse return false;
    if (properties.object.count() == 0) return false;
    var iterator = properties.object.iterator();
    while (iterator.next()) |entry| {
        if (entry.value_ptr.* != .object) return false;
    }
    return true;
}

fn appendMessage(app: App, messages_json: []const u8, message: std.json.Value) ![]u8 {
    const parsed = try std.json.parseFromSlice(std.json.Value, app.gpa, messages_json, .{});
    defer parsed.deinit();
    var array = parsed.value.array;
    try array.append(message);
    const next = try std.json.Stringify.valueAlloc(app.gpa, std.json.Value{ .array = array }, .{});
    app.gpa.free(messages_json);
    return next;
}

fn appendToolResult(app: App, messages_json: []const u8, tool_name: []const u8, result: []const u8) ![]u8 {
    var item: std.Io.Writer.Allocating = .init(app.gpa);
    defer item.deinit();
    try item.writer.writeAll("{\"role\":\"tool\",\"name\":");
    try std.json.Stringify.encodeJsonString(tool_name, .{}, &item.writer);
    try item.writer.writeAll(",\"tool_name\":");
    try std.json.Stringify.encodeJsonString(tool_name, .{}, &item.writer);
    try item.writer.writeAll(",\"content\":");
    try std.json.Stringify.encodeJsonString(result, .{}, &item.writer);
    try item.writer.writeByte('}');
    const parsed_item = try std.json.parseFromSlice(std.json.Value, app.gpa, item.written(), .{});
    defer parsed_item.deinit();
    return appendMessage(app, messages_json, parsed_item.value);
}

fn argumentBody(app: App, arguments: std.json.Value) ![]u8 {
    if (arguments == .string) return app.gpa.dupe(u8, arguments.string);
    return std.json.Stringify.valueAlloc(app.gpa, arguments, .{});
}

fn messagesHaveMedia(messages_json: []const u8) bool {
    const parsed = std.json.parseFromSlice(std.json.Value, std.heap.page_allocator, messages_json, .{}) catch return false;
    defer parsed.deinit();
    if (parsed.value != .array) return false;
    for (parsed.value.array.items) |message| {
        const content = objectField(message, "content") orelse continue;
        if (content != .array) continue;
        for (content.array.items) |part| {
            const kind = stringField(part, "type") orelse continue;
            if (std.mem.eql(u8, kind, "image") or std.mem.eql(u8, kind, "audio")) return true;
        }
    }
    return false;
}

const SkillText = struct {
    name: []const u8,
    description: []const u8,
    body: []const u8,
};

fn activeSkillPrompt(app: App) ![]u8 {
    var dir = std.Io.Dir.cwd().openDir(app.io, app.skills, .{ .iterate = true }) catch |err| switch (err) {
        error.FileNotFound => return app.gpa.dupe(u8, ""),
        else => return err,
    };
    defer dir.close(app.io);
    var ids: std.ArrayList([]u8) = .empty;
    defer {
        for (ids.items) |id| app.gpa.free(id);
        ids.deinit(app.gpa);
    }
    var iterator = dir.iterate();
    while (try iterator.next(app.io)) |entry| {
        if (entry.kind != .directory or !validId(entry.name)) continue;
        if (!skillIsActive(app, entry.name)) continue;
        try ids.append(app.gpa, try app.gpa.dupe(u8, entry.name));
    }
    std.mem.sort([]u8, ids.items, {}, struct {
        fn less(_: void, a: []u8, b: []u8) bool {
            return std.mem.order(u8, a, b) == .lt;
        }
    }.less);

    var out: std.Io.Writer.Allocating = .init(app.gpa);
    errdefer out.deinit();
    var used: usize = 0;
    var started = false;
    for (ids.items) |id| {
        const file = readSkillFile(app, id) orelse continue;
        defer app.gpa.free(file);
        const skill = skillText(file);
        if (started and used >= 8000) {
            try out.writer.writeAll(" The remaining active skills did not fit in this message.");
            break;
        }
        if (!started) {
            try out.writer.writeAll(" Active skills follow. When the user request matches a skill, follow that skill's instructions.");
            started = true;
        }
        const room = if (used >= 8000) 0 else 8000 - used;
        const written = try writeSkillPiece(&out.writer, id, skill, room);
        used += written;
        if (written < skillPieceLen(id, skill)) {
            try out.writer.writeAll(" The rest of this skill did not fit in this message.");
            break;
        }
    }
    return out.toOwnedSlice();
}

fn skillIsActive(app: App, id: []const u8) bool {
    const path = std.fs.path.join(app.gpa, &.{ app.skills, id, "settings.json" }) catch return false;
    defer app.gpa.free(path);
    const bytes = std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(4096)) catch return false;
    defer app.gpa.free(bytes);
    const parsed = std.json.parseFromSlice(std.json.Value, app.gpa, bytes, .{}) catch return false;
    defer parsed.deinit();
    return boolField(parsed.value, "active") orelse false;
}

fn readSkillFile(app: App, id: []const u8) ?[]u8 {
    const path = std.fs.path.join(app.gpa, &.{ app.skills, id, "SKILL.md" }) catch return null;
    defer app.gpa.free(path);
    return std.Io.Dir.cwd().readFileAlloc(app.io, path, app.gpa, .limited(48 * 1024)) catch null;
}

fn skillText(file: []const u8) SkillText {
    if (!std.mem.startsWith(u8, file, "---\n")) return .{ .name = "", .description = "", .body = std.mem.trim(u8, file, " \t\r\n") };
    const rest = file["---\n".len..];
    const end = std.mem.indexOf(u8, rest, "\n---") orelse return .{ .name = "", .description = "", .body = std.mem.trim(u8, file, " \t\r\n") };
    const header = rest[0..end];
    var body = rest[end + "\n---".len ..];
    if (std.mem.startsWith(u8, body, "\n")) body = body[1..];
    return .{
        .name = frontValue(header, "name:"),
        .description = frontValue(header, "description:"),
        .body = std.mem.trim(u8, body, " \t\r\n"),
    };
}

fn frontValue(header: []const u8, key: []const u8) []const u8 {
    var lines = std.mem.splitScalar(u8, header, '\n');
    while (lines.next()) |line| {
        if (!std.mem.startsWith(u8, line, key)) continue;
        return unquote(std.mem.trim(u8, line[key.len..], " \t\r"));
    }
    return "";
}

fn unquote(value: []const u8) []const u8 {
    if (value.len >= 2 and value[0] == value[value.len - 1] and (value[0] == '"' or value[0] == '\'')) {
        return std.mem.trim(u8, value[1 .. value.len - 1], " \t");
    }
    return value;
}

fn skillPieceLen(id: []const u8, skill: SkillText) usize {
    const name = if (skill.name.len != 0) skill.name else id;
    var total: usize = " Skill ".len + name.len + " (".len + id.len + ").".len;
    if (skill.description.len != 0) total += 1 + skill.description.len;
    if (skill.body.len != 0) total += 1 + skill.body.len;
    return total;
}

fn writeSkillPiece(writer: *std.Io.Writer, id: []const u8, skill: SkillText, room: usize) !usize {
    const name = if (skill.name.len != 0) skill.name else id;
    var written: usize = 0;
    try writer.writeAll(" Skill ");
    written += " Skill ".len;
    const name_take = @min(name.len, room -| written);
    try writer.writeAll(name[0..name_take]);
    written += name_take;
    if (written >= room) return written;
    try writer.writeAll(" (");
    written += 2;
    const id_take = @min(id.len, room -| written);
    try writer.writeAll(id[0..id_take]);
    written += id_take;
    if (written >= room) return written;
    try writer.writeAll(").");
    written += 2;
    if (skill.description.len != 0 and written < room) {
        try writer.writeByte(' ');
        written += 1;
        const take = @min(skill.description.len, room -| written);
        try writer.writeAll(skill.description[0..take]);
        written += take;
    }
    if (skill.body.len != 0 and written < room) {
        try writer.writeByte(' ');
        written += 1;
        const take = @min(skill.body.len, room -| written);
        try writer.writeAll(skill.body[0..take]);
        written += take;
    }
    return written;
}

fn withSystemMessage(app: App, messages_value: std.json.Value, tools: []const Tool) ![]u8 {
    var content: std.Io.Writer.Allocating = .init(app.gpa);
    defer content.deinit();
    try content.writer.writeAll("You can call registered tools. A tool is an endpoint binary. Each tool has a schema. Read that schema and fill the method, parameters, and payload it declares. Send those fields as the tool arguments. Call a registered tool when the user asks you to run it or needs its result. A tool whose endpoint is already running this turn is registered and is not called again. If the user asks whether that tool can be used, say it is registered. Answer from the tool result when a tool is called. Image and audio parts in the user message are already available to you. Answer from them. Registered tools:");
    for (tools) |tool| {
        if (tool.archived or !callableSchema(tool.parameters)) continue;
        try content.writer.writeAll(" ");
        try content.writer.writeAll(tool.name);
        try content.writer.writeAll(" (endpoint ");
        try content.writer.writeAll(tool.endpoint);
        try content.writer.writeAll(")");
        if (tool.description.len != 0) {
            try content.writer.writeAll(": ");
            try content.writer.writeAll(tool.description);
        }
        try content.writer.writeByte('.');
    }
    const skills = try activeSkillPrompt(app);
    defer app.gpa.free(skills);
    try content.writer.writeAll(skills);
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("[{\"role\":\"system\",\"content\":");
    try std.json.Stringify.encodeJsonString(content.written(), .{}, &out.writer);
    try out.writer.writeByte('}');
    for (messages_value.array.items) |message| {
        try out.writer.writeByte(',');
        try std.json.Stringify.value(message, .{}, &out.writer);
    }
    try out.writer.writeByte(']');
    return app.gpa.dupe(u8, out.written());
}

fn writeChat(app: App, reply: []const u8, tools_used: []const u8) !void {
    var out: std.Io.Writer.Allocating = .init(app.gpa);
    defer out.deinit();
    try out.writer.writeAll("{\"reply\":");
    try std.json.Stringify.encodeJsonString(reply, .{}, &out.writer);
    try out.writer.writeAll(",\"model\":");
    try std.json.Stringify.encodeJsonString(app.model, .{}, &out.writer);
    try out.writer.writeAll(",\"tools_used\":");
    try out.writer.writeAll(tools_used);
    try out.writer.writeAll("}\n");
    var stdout_buffer: [4096]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(app.io, &stdout_buffer);
    try stdout.interface.writeAll(out.written());
    try stdout.interface.flush();
}

fn toolStack(app: App, request: std.json.Value) ![][]const u8 {
    var list: std.ArrayList([]const u8) = .empty;
    errdefer list.deinit(app.gpa);
    if (objectField(request, "tool_stack")) |field| {
        if (field == .array) {
            for (field.array.items) |item| {
                if (item == .string and validId(item.string)) try list.append(app.gpa, item.string);
            }
        }
    }
    if (!stackContains(list.items, "chat")) try list.append(app.gpa, "chat");
    return list.toOwnedSlice(app.gpa);
}

fn stackContains(stack: []const []const u8, endpoint: []const u8) bool {
    for (stack) |id| {
        if (std.mem.eql(u8, id, endpoint)) return true;
    }
    return false;
}

fn availableTools(app: App, tools: []const Tool, stack: []const []const u8) ![]Tool {
    var active: std.ArrayList(Tool) = .empty;
    errdefer active.deinit(app.gpa);
    for (tools) |tool| {
        if (stackContains(stack, tool.endpoint)) continue;
        if (!tool.archived and callableSchema(tool.parameters)) try active.append(app.gpa, tool);
    }
    return active.toOwnedSlice(app.gpa);
}

fn findTool(tools: []const Tool, name: []const u8) ?Tool {
    for (tools) |tool| {
        if (std.mem.eql(u8, tool.name, name)) return tool;
    }
    return null;
}

fn stringField(value: std.json.Value, key: []const u8) ?[]const u8 {
    if (value != .object) return null;
    const field = value.object.get(key) orelse return null;
    if (field != .string) return null;
    return field.string;
}

fn boolField(value: std.json.Value, key: []const u8) ?bool {
    if (value != .object) return null;
    const field = value.object.get(key) orelse return null;
    return if (field == .bool) field.bool else null;
}

fn objectField(value: std.json.Value, key: []const u8) ?std.json.Value {
    if (value != .object) return null;
    return value.object.get(key);
}

fn callableSchema(raw: std.json.Value) bool {
    if (raw != .object) return false;
    if (schemaProperties(raw) != null) return true;
    return raw.object.get("method") != null or raw.object.get("parameters") != null or raw.object.get("payload") != null;
}

fn schemaProperties(raw: std.json.Value) ?std.json.Value {
    const properties = objectField(raw, "properties") orelse return null;
    if (properties != .object) return null;
    return properties;
}

fn forModel(app: App, raw: std.json.Value) !std.json.Value {
    if (!callableSchema(raw)) return error.InvalidSchema;
    if (schemaProperties(raw) != null) return raw;
    return compileContract(app, raw);
}

fn compileContract(app: App, raw: std.json.Value) !std.json.Value {
    var properties: std.json.ObjectMap = .empty;
    var required = std.json.Array.init(app.gpa);

    if (raw.object.get("method")) |method| {
        try properties.put(app.gpa, "method", try methodSchema(app, method));
        try required.append(.{ .string = "method" });
    }
    if (raw.object.get("parameters")) |parameters| {
        try properties.put(app.gpa, "parameters", try bodySchema(app, parameters, "Named arguments for this call"));
        try required.append(.{ .string = "parameters" });
    }
    if (raw.object.get("payload")) |payload| {
        try properties.put(app.gpa, "payload", try bodySchema(app, payload, "Request body for this call"));
        try required.append(.{ .string = "payload" });
    }
    if (properties.count() == 0) return error.InvalidSchema;

    var schema: std.json.ObjectMap = .empty;
    try schema.put(app.gpa, "type", .{ .string = "object" });
    try schema.put(app.gpa, "properties", .{ .object = properties });
    try schema.put(app.gpa, "required", .{ .array = required });
    return .{ .object = schema };
}

fn methodSchema(app: App, method: std.json.Value) !std.json.Value {
    if (method == .object) {
        if (method.object.get("type") != null or method.object.get("enum") != null or method.object.get("properties") != null) return method;
        return error.InvalidSchema;
    }
    var choices = std.json.Array.init(app.gpa);
    if (method == .string) {
        try choices.append(.{ .string = method.string });
    } else if (method == .array) {
        if (method.array.items.len == 0) return error.InvalidSchema;
        for (method.array.items) |item| {
            if (item != .string) return error.InvalidSchema;
            try choices.append(item);
        }
    } else return error.InvalidSchema;

    var schema: std.json.ObjectMap = .empty;
    try schema.put(app.gpa, "type", .{ .string = "string" });
    try schema.put(app.gpa, "description", .{ .string = "Method for this call" });
    try schema.put(app.gpa, "enum", .{ .array = choices });
    return .{ .object = schema };
}

fn bodySchema(app: App, value: std.json.Value, description: []const u8) !std.json.Value {
    if (value != .object) return error.InvalidSchema;
    if (value.object.get("type") != null or value.object.get("properties") != null) return value;
    var wrapped: std.json.ObjectMap = .empty;
    try wrapped.put(app.gpa, "type", .{ .string = "object" });
    try wrapped.put(app.gpa, "description", .{ .string = description });
    try wrapped.put(app.gpa, "properties", value);
    return .{ .object = wrapped };
}

fn validId(id: []const u8) bool {
    if (id.len == 0 or id.len > 80) return false;
    for (id) |byte| {
        if (!(std.ascii.isAlphanumeric(byte) or byte == '-' or byte == '_')) return false;
    }
    return true;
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
