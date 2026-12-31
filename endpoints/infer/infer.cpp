// Infer endpoint. C++ binary linked to llama.cpp. It loads the selected model
// folder once in a worker and answers chat requests on a Unix socket.
// Each model folder holds manifest.json, the GGUF files, an optional jinja
// template, and settings.json. Vision, audio, and projector tensors stay in
// the mmproj and are loaded with libmtmd when that file is present.

#include "chat.h"
#include "json.h"
#include "llama.h"
#include "mtmd-helper.h"
#include "mtmd.h"

#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {

constexpr int kDefaultMaxTokens = 4096;
constexpr int kDefaultContext = 4096;
constexpr int kDefaultBatch = 512;
constexpr int kMinContext = 512;

std::string env_or(const char * key, const char * fallback) {
    const char * value = std::getenv(key);
    return value && value[0] ? value : fallback;
}

std::string models_root() {
    return env_or("DESK_MODELS", "models");
}

std::string active_path() {
    return env_or("DESK_INFER_ACTIVE", "data/infer/active.json");
}

std::string socket_path() {
    return env_or("DESK_INFER_SOCK", "/tmp/desk-infer.sock");
}

std::string lock_path() {
    return env_or("DESK_INFER_LOCK", "/tmp/desk-infer.lock");
}

std::string pid_path() {
    return env_or("DESK_INFER_PID", "/tmp/desk-infer.pid");
}

struct ModelManifest {
    std::string id;
    std::string name;
    std::string description;
    std::string model;
    std::string mmproj;
    std::string template_name;
    std::string architecture;
    std::string quantization;
    long long parameters = 0;
    int context_max = 0;
    bool vision = false;
    bool audio = false;
    bool tools = false;
    bool thinking = false;
};

struct ModelSettings {
    int context = kDefaultContext;
    int max_tokens = kDefaultMaxTokens;
    double temperature = 1.0;
    int top_k = 64;
    double top_p = 0.95;
    uint32_t seed = LLAMA_DEFAULT_SEED;
    int batch = kDefaultBatch;
    int threads = 0;
    bool thinking = false;
    bool vision = true;
    bool audio = true;
};

bool valid_model_id(const std::string & id) {
    if (id.empty() || id.size() > 80) return false;
    for (unsigned char ch : id) {
        if (!(std::isalnum(ch) || ch == '-' || ch == '_')) return false;
    }
    return true;
}

std::string model_dir(const std::string & id) {
    if (!valid_model_id(id)) throw std::runtime_error("model id is invalid");
    return models_root() + "/" + id;
}

std::string settings_path_for(const std::string & id) {
    return model_dir(id) + "/settings.json";
}

std::string manifest_path_for(const std::string & id) {
    return model_dir(id) + "/manifest.json";
}

std::string read_text_file(const std::string & path) {
    std::ifstream in(path);
    if (!in) throw std::runtime_error("cannot read " + path);
    std::ostringstream out;
    out << in.rdbuf();
    return out.str();
}

void write_text_file(const std::string & path, const std::string & text) {
    const size_t slash = path.rfind('/');
    if (slash != std::string::npos) {
        const std::string dir = path.substr(0, slash);
        if (::mkdir(dir.c_str(), 0755) != 0 && errno != EEXIST) {
            throw std::runtime_error("cannot create " + dir);
        }
    }
    const std::string temp = path + ".tmp";
    {
        std::ofstream out(temp, std::ios::trunc);
        if (!out) throw std::runtime_error("cannot write " + temp);
        out << text;
    }
    if (::rename(temp.c_str(), path.c_str()) != 0) {
        throw std::runtime_error("cannot save " + path);
    }
}

std::string json_string(const common_json & object, const char * key, const std::string & fallback = "") {
    if (!object.contains(key) || !object.at(key).is_string()) return fallback;
    return object.at(key).get<std::string>();
}

bool json_bool(const common_json & object, const char * key, bool fallback) {
    if (!object.contains(key) || !object.at(key).is_boolean()) return fallback;
    return object.at(key).get<bool>();
}

int json_int(const common_json & object, const char * key, int fallback) {
    if (!object.contains(key) || !object.at(key).is_number_integer()) return fallback;
    return object.at(key).get<int>();
}

double json_float(const common_json & object, const char * key, double fallback) {
    if (!object.contains(key) || !object.at(key).is_number()) return fallback;
    return object.at(key).get<double>();
}

bool relative_name(const std::string & name) {
    if (name.empty() || name[0] == '/' || name.find("..") != std::string::npos) return false;
    if (name.find('/') != std::string::npos || name.find('\\') != std::string::npos) return false;
    return true;
}

std::string resolve_in_folder(const std::string & folder, const std::string & name) {
    if (!relative_name(name)) throw std::runtime_error("model file must stay inside the model folder");
    const std::string path = folder + "/" + name;
    char folder_real[4096];
    char file_real[4096];
    if (!::realpath(folder.c_str(), folder_real)) throw std::runtime_error("model folder is missing");
    if (!::realpath(path.c_str(), file_real)) throw std::runtime_error("missing model file " + name);
    const std::string base(folder_real);
    const std::string file(file_real);
    if (file.size() <= base.size() || file.compare(0, base.size(), base) != 0 || file[base.size()] != '/') {
        throw std::runtime_error("model file must stay inside the model folder");
    }
    return file;
}

ModelManifest load_manifest(const std::string & id) {
    const common_json parsed = common_json::parse(read_text_file(manifest_path_for(id)));
    if (!parsed.is_object()) throw std::runtime_error("manifest must be a JSON object");
    ModelManifest manifest;
    manifest.id = json_string(parsed, "id", id);
    if (manifest.id != id) throw std::runtime_error("manifest id must match the folder name");
    manifest.name = json_string(parsed, "name", id);
    manifest.description = json_string(parsed, "description");
    manifest.model = json_string(parsed, "model");
    manifest.mmproj = json_string(parsed, "mmproj");
    manifest.template_name = json_string(parsed, "template");
    manifest.architecture = json_string(parsed, "architecture");
    manifest.quantization = json_string(parsed, "quantization");
    if (parsed.contains("parameters") && parsed.at("parameters").is_number_integer()) {
        manifest.parameters = parsed.at("parameters").get<long long>();
    }
    manifest.context_max = json_int(parsed, "context_max", 0);
    manifest.vision = json_bool(parsed, "vision", !manifest.mmproj.empty());
    manifest.audio = json_bool(parsed, "audio", !manifest.mmproj.empty());
    manifest.tools = json_bool(parsed, "tools", false);
    manifest.thinking = json_bool(parsed, "thinking", false);
    if (manifest.model.empty()) throw std::runtime_error("manifest model file is required");
    resolve_in_folder(model_dir(id), manifest.model);
    if (!manifest.mmproj.empty()) resolve_in_folder(model_dir(id), manifest.mmproj);
    if (!manifest.template_name.empty()) resolve_in_folder(model_dir(id), manifest.template_name);
    return manifest;
}

ModelSettings default_settings(const ModelManifest & manifest) {
    ModelSettings settings;
    settings.vision = manifest.vision && !manifest.mmproj.empty();
    settings.audio = manifest.audio && !manifest.mmproj.empty();
    const int from_env = []() {
        const std::string text = env_or("DESK_N_CTX", "");
        if (text.empty()) return 0;
        char * end = nullptr;
        const long value = std::strtol(text.c_str(), &end, 10);
        if (end == text.c_str() || *end != '\0' || value <= 0 || value > 10000000) return 0;
        return static_cast<int>(value);
    }();
    if (from_env > 0) settings.context = from_env;
    return settings;
}

ModelSettings load_settings(const std::string & id, const ModelManifest & manifest) {
    ModelSettings settings = default_settings(manifest);
    std::ifstream in(settings_path_for(id));
    if (!in) return settings;
    std::ostringstream out;
    out << in.rdbuf();
    const common_json parsed = common_json::parse_no_throw(out.str());
    if (parsed.is_discarded() || !parsed.is_object()) return settings;
    settings.context = json_int(parsed, "context", settings.context);
    settings.max_tokens = json_int(parsed, "max_tokens", settings.max_tokens);
    settings.temperature = json_float(parsed, "temperature", settings.temperature);
    settings.top_k = json_int(parsed, "top_k", settings.top_k);
    settings.top_p = json_float(parsed, "top_p", settings.top_p);
    if (parsed.contains("seed") && parsed.at("seed").is_number_integer()) {
        const long long seed = parsed.at("seed").get<long long>();
        if (seed >= 0) settings.seed = static_cast<uint32_t>(seed);
    }
    settings.batch = json_int(parsed, "batch", settings.batch);
    settings.threads = json_int(parsed, "threads", settings.threads);
    settings.thinking = json_bool(parsed, "thinking", settings.thinking);
    settings.vision = json_bool(parsed, "vision", settings.vision);
    settings.audio = json_bool(parsed, "audio", settings.audio);
    return settings;
}

void write_settings_file(const std::string & id, const ModelSettings & settings) {
    common_json body = common_json::object();
    body["context"] = settings.context;
    body["max_tokens"] = settings.max_tokens;
    body["temperature"] = settings.temperature;
    body["top_k"] = settings.top_k;
    body["top_p"] = settings.top_p;
    body["seed"] = settings.seed;
    body["batch"] = settings.batch;
    body["threads"] = settings.threads;
    body["thinking"] = settings.thinking;
    body["vision"] = settings.vision;
    body["audio"] = settings.audio;
    write_text_file(settings_path_for(id), body.dump(2) + "\n");
}

std::string active_model_id() {
    std::ifstream in(active_path());
    if (in) {
        std::ostringstream out;
        out << in.rdbuf();
        const common_json parsed = common_json::parse_no_throw(out.str());
        if (!parsed.is_discarded() && parsed.is_object()) {
            const std::string id = json_string(parsed, "model");
            if (valid_model_id(id)) return id;
        }
    }
    return "gemma4";
}

void write_active_model(const std::string & id) {
    if (!valid_model_id(id)) throw std::runtime_error("model id is invalid");
    common_json body = common_json::object();
    body["model"] = id;
    write_text_file(active_path(), body.dump() + "\n");
}

std::vector<std::string> list_model_ids() {
    std::vector<std::string> ids;
    DIR * dir = ::opendir(models_root().c_str());
    if (!dir) return ids;
    while (dirent * entry = ::readdir(dir)) {
        const std::string id = entry->d_name;
        if (!valid_model_id(id)) continue;
        std::ifstream manifest(manifest_path_for(id));
        if (manifest) ids.push_back(id);
    }
    ::closedir(dir);
    std::sort(ids.begin(), ids.end());
    return ids;
}

bool load_settings_changed(const ModelSettings & before, const ModelSettings & after) {
    return before.context != after.context || before.batch != after.batch || before.threads != after.threads
        || before.vision != after.vision || before.audio != after.audio;
}

std::string read_file(const std::string & path) {
    std::ifstream in(path);
    if (!in) {
        throw std::runtime_error("cannot read " + path);
    }
    std::ostringstream out;
    out << in.rdbuf();
    return out.str();
}

std::vector<unsigned char> read_bytes(const std::string & path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        throw std::runtime_error("cannot read media file " + path);
    }
    return std::vector<unsigned char>(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

std::string read_stdin() {
    std::ostringstream out;
    out << std::cin.rdbuf();
    return out.str();
}

bool write_all(int fd, const void * data, size_t size) {
    const char * cursor = static_cast<const char *>(data);
    while (size > 0) {
        const ssize_t n = ::write(fd, cursor, size);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        cursor += n;
        size -= static_cast<size_t>(n);
    }
    return true;
}

bool read_all(int fd, void * data, size_t size) {
    char * cursor = static_cast<char *>(data);
    while (size > 0) {
        const ssize_t n = ::read(fd, cursor, size);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        cursor += n;
        size -= static_cast<size_t>(n);
    }
    return true;
}

bool send_frame(int fd, const std::string & body) {
    const uint32_t length = htonl(static_cast<uint32_t>(body.size()));
    return write_all(fd, &length, sizeof(length)) && write_all(fd, body.data(), body.size());
}

bool recv_frame(int fd, std::string & body) {
    uint32_t length = 0;
    if (!read_all(fd, &length, sizeof(length))) return false;
    length = ntohl(length);
    if (length > 160 * 1024 * 1024) return false;
    body.assign(length, '\0');
    return length == 0 || read_all(fd, body.data(), length);
}

int connect_worker() {
    const int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    sockaddr_un addr {};
    addr.sun_family = AF_UNIX;
    const std::string path = socket_path();
    if (path.size() >= sizeof(addr.sun_path)) {
        ::close(fd);
        return -1;
    }
    std::snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path.c_str());
    if (::connect(fd, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) != 0) {
        ::close(fd);
        return -1;
    }
    return fd;
}

std::string self_path() {
    char buf[4096];
    const ssize_t n = ::readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n < 0) throw std::runtime_error("cannot resolve infer binary");
    buf[n] = '\0';
    return buf;
}

void start_worker() {
    const int lock_fd = ::open(lock_path().c_str(), O_CREAT | O_RDWR, 0644);
    if (lock_fd < 0) throw std::runtime_error("cannot open infer lock");
    if (::flock(lock_fd, LOCK_EX) != 0) {
        ::close(lock_fd);
        throw std::runtime_error("cannot lock infer worker");
    }
    const int existing = connect_worker();
    if (existing >= 0) {
        ::close(existing);
        ::flock(lock_fd, LOCK_UN);
        ::close(lock_fd);
        return;
    }

    const pid_t pid = ::fork();
    if (pid < 0) {
        ::flock(lock_fd, LOCK_UN);
        ::close(lock_fd);
        throw std::runtime_error("cannot start infer worker");
    }
    if (pid == 0) {
        ::setsid();
        const int log_fd = ::open("/tmp/desk-infer.log", O_CREAT | O_WRONLY | O_APPEND, 0644);
        if (log_fd >= 0) {
            ::dup2(log_fd, STDERR_FILENO);
            ::dup2(log_fd, STDOUT_FILENO);
            if (log_fd > STDERR_FILENO) ::close(log_fd);
        }
        const std::string exe = self_path();
        ::execl(exe.c_str(), exe.c_str(), "--worker", static_cast<char *>(nullptr));
        _exit(127);
    }

    for (int i = 0; i < 1800; ++i) {
        int status = 0;
        const pid_t waited = ::waitpid(pid, &status, WNOHANG);
        if (waited == pid) {
            ::flock(lock_fd, LOCK_UN);
            ::close(lock_fd);
            throw std::runtime_error("infer worker exited before it was ready");
        }
        const int fd = connect_worker();
        if (fd >= 0) {
            ::close(fd);
            ::flock(lock_fd, LOCK_UN);
            ::close(lock_fd);
            return;
        }
        ::usleep(200000);
    }
    ::flock(lock_fd, LOCK_UN);
    ::close(lock_fd);
    throw std::runtime_error("infer worker did not start");
}

std::string error_json(const std::string & message) {
    common_json out = common_json::object();
    out["error"] = message;
    return out.dump();
}

struct Engine {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    llama_sampler * sampler = nullptr;
    llama_batch_ext * batch = nullptr;
    const llama_vocab * vocab = nullptr;
    mtmd_context * mtmd = nullptr;
    common_chat_templates_ptr templates;
    std::string model_id;
    ModelManifest manifest;
    ModelSettings settings;

    Engine() = default;
    Engine(const Engine &) = delete;
    Engine & operator=(const Engine &) = delete;
    Engine(Engine && other) noexcept { *this = std::move(other); }
    Engine & operator=(Engine && other) noexcept {
        if (this == &other) return *this;
        this->~Engine();
        model = other.model;
        ctx = other.ctx;
        sampler = other.sampler;
        batch = other.batch;
        vocab = other.vocab;
        mtmd = other.mtmd;
        templates = std::move(other.templates);
        model_id = std::move(other.model_id);
        manifest = std::move(other.manifest);
        settings = other.settings;
        other.model = nullptr;
        other.ctx = nullptr;
        other.sampler = nullptr;
        other.batch = nullptr;
        other.vocab = nullptr;
        other.mtmd = nullptr;
        return *this;
    }

    ~Engine() {
        if (mtmd) mtmd_free(mtmd);
        if (batch) llama_batch_ext_free(batch);
        if (sampler) llama_sampler_free(sampler);
        if (ctx) llama_free(ctx);
        if (model) llama_model_free(model);
        mtmd = nullptr;
        batch = nullptr;
        sampler = nullptr;
        ctx = nullptr;
        model = nullptr;
    }
};

void quiet_log(ggml_log_level level, const char * text, void *) {
    if (level >= GGML_LOG_LEVEL_ERROR) {
        std::fputs(text, stderr);
    }
}

void rebuild_sampler(Engine & engine) {
    if (engine.sampler) llama_sampler_free(engine.sampler);
    engine.sampler = llama_sampler_chain_init(llama_sampler_chain_default_params());
    llama_sampler_chain_add(engine.sampler, llama_sampler_init_top_k(engine.settings.top_k));
    llama_sampler_chain_add(engine.sampler, llama_sampler_init_top_p(static_cast<float>(engine.settings.top_p), 1));
    llama_sampler_chain_add(engine.sampler, llama_sampler_init_temp(static_cast<float>(engine.settings.temperature)));
    llama_sampler_chain_add(engine.sampler, llama_sampler_init_dist(engine.settings.seed));
}

void refresh_runtime_settings(Engine & engine) {
    const ModelSettings latest = load_settings(engine.model_id, engine.manifest);
    engine.settings.max_tokens = latest.max_tokens;
    engine.settings.temperature = latest.temperature;
    engine.settings.top_k = latest.top_k;
    engine.settings.top_p = latest.top_p;
    engine.settings.seed = latest.seed;
    engine.settings.thinking = latest.thinking;
    rebuild_sampler(engine);
}

Engine load_engine() {
    llama_log_set(quiet_log, nullptr);
    mtmd_helper_log_set(quiet_log, nullptr);
    llama_backend_init();

    Engine engine;
    engine.model_id = active_model_id();
    engine.manifest = load_manifest(engine.model_id);
    engine.settings = load_settings(engine.model_id, engine.manifest);
    const std::string folder = model_dir(engine.model_id);
    const std::string model_file = resolve_in_folder(folder, engine.manifest.model);

    llama_model_params model_params = llama_model_default_params();
    model_params.n_gpu_layers = 0;
    engine.model = llama_model_load_from_file(model_file.c_str(), model_params);
    if (!engine.model) {
        throw std::runtime_error("failed to load " + model_file);
    }

    const int requested = engine.settings.context;
    const int trained = llama_model_n_ctx_train(engine.model);
    if (engine.settings.batch < 1) {
        throw std::runtime_error("batch size must be at least 1");
    }
    if (requested < kMinContext) {
        throw std::runtime_error("context window must be at least " + std::to_string(kMinContext));
    }
    if (trained > 0 && requested > trained) {
        throw std::runtime_error("context window cannot exceed the model maximum of " + std::to_string(trained));
    }
    if (engine.settings.batch > requested) {
        throw std::runtime_error("batch size cannot exceed the context window");
    }
    if (engine.settings.max_tokens < 1) {
        throw std::runtime_error("reply length must be at least 1");
    }
    if (engine.settings.threads < 0) {
        throw std::runtime_error("threads cannot be negative");
    }

    llama_context_params ctx_params = llama_context_default_params();
    ctx_params.n_ctx = static_cast<uint32_t>(requested);
    ctx_params.n_batch = static_cast<uint32_t>(engine.settings.batch);
    ctx_params.n_ubatch = static_cast<uint32_t>(engine.settings.batch);
    if (engine.settings.threads > 0) {
        ctx_params.n_threads = engine.settings.threads;
        ctx_params.n_threads_batch = engine.settings.threads;
    }
    engine.ctx = llama_init_from_model(engine.model, ctx_params);
    if (!engine.ctx) {
        throw std::runtime_error("failed to create llama context");
    }

    const bool want_media = (engine.settings.vision || engine.settings.audio) && !engine.manifest.mmproj.empty();
    if (want_media) {
        const std::string mmproj_file = resolve_in_folder(folder, engine.manifest.mmproj);
        mtmd_context_params mtmd_params = mtmd_context_params_default();
        mtmd_params.use_gpu = false;
        mtmd_params.print_timings = false;
        mtmd_params.warmup = true;
        {
            const int n_ubatch = static_cast<int>(llama_n_ubatch(engine.ctx));
            const auto mem = mtmd_get_memory_usage(mmproj_file.c_str(), mtmd_params);
            if (mem.use_non_causal && mem.image_max_tokens > n_ubatch) {
                mtmd_params.image_max_tokens = n_ubatch;
                mtmd_params.image_min_tokens = std::min(mtmd_params.image_min_tokens, n_ubatch);
            }
        }
        engine.mtmd = mtmd_init_from_file(mmproj_file.c_str(), engine.model, mtmd_params);
        if (!engine.mtmd) {
            throw std::runtime_error("failed to load " + mmproj_file);
        }
        if (engine.settings.vision && !mtmd_support_vision(engine.mtmd)) {
            throw std::runtime_error("mmproj did not load vision tensors");
        }
        if (engine.settings.audio && !mtmd_support_audio(engine.mtmd)) {
            throw std::runtime_error("mmproj did not load audio tensors");
        }
    }

    engine.vocab = llama_model_get_vocab(engine.model);
    rebuild_sampler(engine);
    engine.batch = llama_batch_ext_init(engine.ctx);
    const std::string template_text = engine.manifest.template_name.empty()
        ? std::string()
        : read_file(resolve_in_folder(folder, engine.manifest.template_name));
    engine.templates = common_chat_templates_init(engine.model, template_text);
    return engine;
}

void decode_tokens(Engine & engine, const std::vector<llama_token> & tokens) {
    const int n_batch = static_cast<int>(llama_n_batch(engine.ctx));
    size_t offset = 0;
    while (offset < tokens.size()) {
        const int n_ctx_used = llama_memory_seq_pos_max(llama_get_memory(engine.ctx), 0) + 1;
        const int chunk = std::min(n_batch, static_cast<int>(tokens.size() - offset));
        if (n_ctx_used + chunk > llama_n_ctx(engine.ctx)) {
            throw std::runtime_error("prompt exceeds context");
        }
        llama_batch_ext_clear(engine.batch);
        for (int i = 0; i < chunk; ++i) {
            const int32_t idx = llama_batch_ext_add_token(engine.batch, 0, tokens[offset + static_cast<size_t>(i)]);
            const llama_pos pos = n_ctx_used + i;
            llama_batch_ext_set_pos(engine.batch, idx, &pos);
            llama_batch_ext_set_output_logits(engine.batch, idx, offset + static_cast<size_t>(chunk) == tokens.size() && i == chunk - 1);
        }
        const int ret = llama_process(engine.ctx, LLAMA_PROCESS_TYPE_DECODE, engine.batch);
        if (ret != 0) {
            throw std::runtime_error("llama decode failed");
        }
        offset += static_cast<size_t>(chunk);
    }
}

common_chat_input tokenize_for_parse(const llama_vocab * vocab, const std::string & text) {
    const auto tokens = common_tokenize(vocab, text, false, true);
    common_chat_input input;
    size_t pos = 0;
    for (const llama_token token : tokens) {
        std::string piece = common_token_to_piece(vocab, token, true);
        if (piece.empty()) continue;
        if (pos < text.size() && text.compare(pos, piece.size(), piece) == 0) {
            input.append(piece, token);
            pos += piece.size();
            continue;
        }
        if (piece[0] == ' ' && pos < text.size() && text.compare(pos, piece.size() - 1, piece.c_str() + 1) == 0) {
            input.append(piece.substr(1), token);
            pos += piece.size() - 1;
            continue;
        }
        return common_chat_input(text);
    }
    if (pos != text.size()) {
        return common_chat_input(text);
    }
    return input;
}

using StreamFn = std::function<void(const std::string &)>;

bool request_wants_stream(const common_json & request) {
    return request.contains("stream") && request.at("stream").is_boolean() && request.at("stream").get<bool>();
}

bool body_wants_stream(const std::string & body) {
    const common_json parsed = common_json::parse_no_throw(body);
    return !parsed.is_discarded() && request_wants_stream(parsed);
}

bool prompt_opens_thought(const std::string & prompt) {
    const std::string marker = "<|channel>thought";
    size_t end = prompt.size();
    while (end > 0 && std::isspace(static_cast<unsigned char>(prompt[end - 1]))) {
        --end;
    }
    return end >= marker.size() && prompt.compare(end - marker.size(), marker.size(), marker) == 0;
}

size_t partial_tag_suffix(const std::string & text, const std::vector<std::string> & tags) {
    size_t keep = 0;
    for (const std::string & tag : tags) {
        if (tag.size() < 2) continue;
        const size_t max = std::min(text.size(), tag.size() - 1);
        for (size_t len = max; len > 0; --len) {
            if (text.compare(text.size() - len, len, tag, 0, len) == 0) {
                keep = std::max(keep, len);
                break;
            }
        }
    }
    return keep;
}

// Gemma 4 writes the reply after <|channel>thought ... <channel|>. That channel is not the reply.
// Holding it back here keeps it off the stream and out of the reply token budget.
struct ChannelSplit {
    bool in_thought = false;
    bool in_tool = false;
    std::string hold;

    struct Feed {
        std::string visible;
        bool thought = false;
    };

    Feed push(const std::string & piece) {
        const bool was_hidden = in_thought || in_tool;
        hold += piece;
        std::string visible;
        const std::vector<std::string> content_tags = {"<|channel>thought", "<|channel>", "<|tool_call>", "<|think|>", "<|turn>", "<turn|>"};
        const std::vector<std::string> thought_tags = {"<channel|>", "<|tool_call>"};
        while (!hold.empty() && !in_tool) {
            if (in_thought) {
                const size_t end_channel = hold.find("<channel|>");
                const size_t tool = hold.find("<|tool_call>");
                if (end_channel == std::string::npos && tool == std::string::npos) {
                    hold = hold.substr(hold.size() - partial_tag_suffix(hold, thought_tags));
                    break;
                }
                if (tool != std::string::npos && (end_channel == std::string::npos || tool < end_channel)) {
                    in_tool = true;
                    hold.clear();
                    break;
                }
                hold.erase(0, end_channel + std::string("<channel|>").size());
                in_thought = false;
                continue;
            }
            const size_t thought = hold.find("<|channel>thought");
            const size_t tool = hold.find("<|tool_call>");
            if (thought == std::string::npos && tool == std::string::npos) {
                const size_t keep = partial_tag_suffix(hold, content_tags);
                visible.append(hold, 0, hold.size() - keep);
                hold = hold.substr(hold.size() - keep);
                break;
            }
            const bool tool_first = tool != std::string::npos && (thought == std::string::npos || tool < thought);
            const size_t at = tool_first ? tool : thought;
            visible.append(hold, 0, at);
            if (tool_first) {
                in_tool = true;
                hold.clear();
                break;
            }
            hold.erase(0, at + std::string("<|channel>thought").size());
            in_thought = true;
        }
        Feed fed;
        fed.visible = std::move(visible);
        fed.thought = fed.visible.empty() && (was_hidden || in_thought || in_tool);
        return fed;
    }

    std::string finish() {
        if (in_thought || in_tool) {
            hold.clear();
            return "";
        }
        const std::vector<std::string> content_tags = {"<|channel>thought", "<|channel>", "<|tool_call>", "<|think|>", "<|turn>", "<turn|>"};
        const size_t keep = partial_tag_suffix(hold, content_tags);
        if (keep == hold.size()) {
            hold.clear();
            return "";
        }
        std::string rest = hold.substr(0, hold.size() - keep);
        hold.clear();
        return rest;
    }
};

std::string strip_thought_channel(const std::string & text) {
    std::string out;
    size_t cursor = 0;
    const std::string start = "<|channel>thought";
    const std::string end = "<channel|>";
    while (cursor < text.size()) {
        const size_t at = text.find(start, cursor);
        if (at == std::string::npos) {
            out.append(text, cursor, std::string::npos);
            break;
        }
        out.append(text, cursor, at - cursor);
        const size_t close = text.find(end, at + start.size());
        if (close == std::string::npos) break;
        cursor = close + end.size();
    }
    size_t begin = 0;
    while (begin < out.size() && std::isspace(static_cast<unsigned char>(out[begin]))) ++begin;
    size_t last = out.size();
    while (last > begin && std::isspace(static_cast<unsigned char>(out[last - 1]))) --last;
    return out.substr(begin, last - begin);
}

std::string decode_piece(const llama_vocab * vocab, llama_token token) {
    std::string piece(256, '\0');
    int n = llama_token_to_piece(vocab, token, piece.data(), static_cast<int32_t>(piece.size()), 0, true);
    if (n < 0) {
        piece.assign(static_cast<size_t>(-n), '\0');
        n = llama_token_to_piece(vocab, token, piece.data(), static_cast<int32_t>(piece.size()), 0, true);
    }
    if (n < 0) throw std::runtime_error("failed to decode token");
    piece.resize(static_cast<size_t>(n));
    return piece;
}

std::string sample_reply(Engine & engine, const StreamFn & on_piece, bool start_in_thought) {
    ChannelSplit split;
    split.in_thought = start_in_thought;
    std::string text;
    if (on_piece && start_in_thought) on_piece("<|channel>thought\n");
    int content_tokens = 0;
    int thought_tokens = 0;
    const int reply_budget = std::max(1, engine.settings.max_tokens);
    const int thought_budget = (engine.settings.thinking || start_in_thought) ? std::max(reply_budget, 2048) : 64;
    for (int i = 0; i < 8192; ++i) {
        if (content_tokens >= reply_budget) break;
        if (thought_tokens >= thought_budget && (split.in_thought || split.in_tool)) break;
        const llama_token token = llama_sampler_sample(engine.sampler, engine.ctx, -1);
        if (llama_vocab_is_eog(engine.vocab, token)) break;

        const std::string piece = decode_piece(engine.vocab, token);
        text += piece;
        const bool was_hidden = split.in_thought || split.in_tool;
        const ChannelSplit::Feed fed = split.push(piece);
        if (on_piece && !piece.empty()) on_piece(piece);
        if (!fed.visible.empty()) {
            ++content_tokens;
        } else if (was_hidden || fed.thought || split.in_thought || split.in_tool) {
            ++thought_tokens;
        } else {
            // A partial channel tag is neither reply text nor a finished thought.
        }
        decode_tokens(engine, std::vector<llama_token>{token});
    }
    return text;
}

std::string generate(Engine & engine, const std::string & prompt, const StreamFn & on_piece) {
    refresh_runtime_settings(engine);
    llama_memory_clear(llama_get_memory(engine.ctx), true);
    llama_sampler_reset(engine.sampler);

    const int n_prompt = -llama_tokenize(engine.vocab, prompt.c_str(), static_cast<int32_t>(prompt.size()), nullptr, 0, true, true);
    if (n_prompt <= 0) {
        throw std::runtime_error("failed to size prompt tokens");
    }
    std::vector<llama_token> tokens(static_cast<size_t>(n_prompt));
    if (llama_tokenize(engine.vocab, prompt.c_str(), static_cast<int32_t>(prompt.size()), tokens.data(), n_prompt, true, true) < 0) {
        throw std::runtime_error("failed to tokenize prompt");
    }
    decode_tokens(engine, tokens);
    return sample_reply(engine, on_piece, prompt_opens_thought(prompt));
}

void replace_all(std::string & text, const std::string & from, const std::string & to) {
    if (from.empty()) return;
    size_t pos = 0;
    while ((pos = text.find(from, pos)) != std::string::npos) {
        text.replace(pos, from.size(), to);
        pos += to.size();
    }
}

size_t count_substr(const std::string & text, const std::string & needle) {
    if (needle.empty()) return 0;
    size_t count = 0;
    size_t pos = 0;
    while ((pos = text.find(needle, pos)) != std::string::npos) {
        ++count;
        pos += needle.size();
    }
    return count;
}

std::vector<unsigned char> decode_base64(const std::string & text) {
    static const int table[256] = {
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
        52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
        -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
        15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
        -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
        41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
        -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
    };
    std::vector<unsigned char> out;
    int val = 0;
    int bits = -8;
    for (unsigned char ch : text) {
        if (std::isspace(ch)) continue;
        if (ch == '=') break;
        const int decoded = table[ch];
        if (decoded < 0) {
            throw std::runtime_error("invalid base64 media payload");
        }
        val = (val << 6) + decoded;
        bits += 6;
        if (bits >= 0) {
            out.push_back(static_cast<unsigned char>((val >> bits) & 0xFF));
            bits -= 8;
        }
    }
    if (out.empty()) {
        throw std::runtime_error("empty base64 media payload");
    }
    return out;
}

bool looks_like_path(const std::string & value) {
    return value.rfind("/", 0) == 0 || value.rfind("./", 0) == 0 || value.rfind("file://", 0) == 0;
}

std::vector<unsigned char> decode_media_value(const std::string & value) {
    if (value.rfind("data:", 0) == 0) {
        const size_t comma = value.find(',');
        if (comma == std::string::npos) {
            throw std::runtime_error("invalid data URL media payload");
        }
        const std::string header = value.substr(0, comma);
        const std::string payload = value.substr(comma + 1);
        if (header.find(";base64") != std::string::npos) {
            return decode_base64(payload);
        }
        return std::vector<unsigned char>(payload.begin(), payload.end());
    }
    if (looks_like_path(value)) {
        std::string path = value;
        if (path.rfind("file://", 0) == 0) {
            path = path.substr(7);
        }
        return read_bytes(path);
    }
    return decode_base64(value);
}

std::string media_payload(const common_json & part) {
    if (part.contains("image_url")) {
        const common_json & value = part.at("image_url");
        if (value.is_string()) return value;
        if (value.is_object() && value.contains("url") && value.at("url").is_string()) {
            return value.at("url");
        }
    }
    if (part.contains("input_audio")) {
        const common_json & value = part.at("input_audio");
        if (value.is_string()) return value;
        if (value.is_object() && value.contains("data") && value.at("data").is_string()) {
            return value.at("data");
        }
    }
    for (const char * key : {"image", "audio", "data", "url", "path"}) {
        if (part.contains(key) && part.at(key).is_string()) {
            return part.at(key);
        }
    }
    throw std::runtime_error("media content part has no payload");
}

bool is_image_type(const std::string & type) {
    return type == "image" || type == "image_url";
}

bool is_audio_type(const std::string & type) {
    return type == "audio" || type == "input_audio";
}

void collect_media_list(const common_json & items, std::vector<std::vector<unsigned char>> & media) {
    if (!items.is_array()) {
        throw std::runtime_error("media list must be an array");
    }
    for (const auto & item : items) {
        if (item.is_string()) {
            media.push_back(decode_media_value(item));
            continue;
        }
        if (item.is_object()) {
            media.push_back(decode_media_value(media_payload(item)));
            continue;
        }
        throw std::runtime_error("media list item must be a string or object");
    }
}

std::vector<common_chat_msg> parse_messages(const common_json & messages, std::vector<std::vector<unsigned char>> & media) {
    if (!messages.is_array()) {
        throw std::runtime_error("messages must be an array");
    }
    std::vector<common_chat_msg> msgs;
    for (const auto & message : messages) {
        if (!message.is_object()) {
            throw std::runtime_error("message must be an object");
        }
        if (!message.contains("role")) {
            throw std::runtime_error("message is missing role");
        }
        common_chat_msg msg;
        msg.role = message.at("role");
        const bool has_content = message.contains("content");
        const bool has_tool_calls = message.contains("tool_calls");
        if (has_content) {
            const common_json & content = message.at("content");
            if (content.is_string()) {
                msg.content = content;
            } else if (content.is_array()) {
                for (const auto & part : content) {
                    if (!part.contains("type")) {
                        throw std::runtime_error("content part is missing type");
                    }
                    const std::string type = part.at("type");
                    common_chat_msg_content_part msg_part;
                    msg_part.type = type;
                    if (type == "text" || type == "media_marker") {
                        msg_part.text = part.at("text");
                    } else if (type == "tool_reference") {
                        msg_part.name = part.at("name");
                    } else if (is_image_type(type) || is_audio_type(type)) {
                        media.push_back(decode_media_value(media_payload(part)));
                    } else {
                        throw std::runtime_error("unsupported content part type: " + type);
                    }
                    msg.content_parts.push_back(msg_part);
                }
            } else if (!content.is_null()) {
                throw std::runtime_error("content must be a string or array");
            }
        }
        if (has_tool_calls) {
            for (const auto & tool_call : message.at("tool_calls")) {
                common_chat_tool_call tc;
                if (!tool_call.contains("type") || std::string(tool_call.at("type")) != "function") {
                    throw std::runtime_error("unsupported tool call");
                }
                if (!tool_call.contains("function")) {
                    throw std::runtime_error("tool call is missing function");
                }
                const common_json & fc = tool_call.at("function");
                if (!fc.contains("name")) {
                    throw std::runtime_error("tool call is missing name");
                }
                tc.name = fc.at("name");
                if (fc.contains("arguments")) {
                    const common_json & args = fc.at("arguments");
                    tc.arguments = args.is_string() ? std::string(args) : args.dump();
                }
                if (tool_call.contains("id")) {
                    tc.id = tool_call.at("id");
                }
                msg.tool_calls.push_back(tc);
            }
        }
        if (message.contains("name")) msg.tool_name = message.at("name");
        if (message.contains("tool_call_id")) msg.tool_call_id = message.at("tool_call_id");
        msgs.push_back(std::move(msg));
    }
    return msgs;
}

struct BitmapList {
    std::vector<mtmd_bitmap *> items;

    BitmapList() = default;
    BitmapList(const BitmapList &) = delete;
    BitmapList & operator=(const BitmapList &) = delete;
    ~BitmapList() {
        for (mtmd_bitmap * bitmap : items) {
            mtmd_bitmap_free(bitmap);
        }
    }

    std::vector<const mtmd_bitmap *> c_ptr() const {
        std::vector<const mtmd_bitmap *> out(items.size());
        for (size_t i = 0; i < items.size(); ++i) {
            out[i] = items[i];
        }
        return out;
    }
};

std::string generate_media(Engine & engine, std::string prompt, const std::vector<std::vector<unsigned char>> & media, const StreamFn & on_piece) {
    refresh_runtime_settings(engine);
    if (!engine.mtmd) {
        throw std::runtime_error("this model has no vision or audio projector");
    }
    llama_memory_clear(llama_get_memory(engine.ctx), true);
    llama_sampler_reset(engine.sampler);

    const std::string marker = mtmd_get_marker(engine.mtmd);
    replace_all(prompt, "<|image|>", marker);
    replace_all(prompt, "<|audio|>", marker);
    if (count_substr(prompt, marker) < media.size()) {
        const std::string generation = "<|turn>model\n";
        const size_t insert_at = prompt.rfind(generation);
        std::string extra;
        for (size_t i = count_substr(prompt, marker); i < media.size(); ++i) {
            extra += marker;
        }
        if (insert_at == std::string::npos) {
            prompt += extra;
        } else {
            prompt.insert(insert_at, extra);
        }
    }
    if (count_substr(prompt, marker) != media.size()) {
        throw std::runtime_error("media marker count does not match media inputs");
    }

    BitmapList bitmaps;
    const mtmd_helper_init_opt opt = mtmd_helper_init_opt_default();
    for (const auto & bytes : media) {
        const auto wrapper = mtmd_helper_bitmap_init_from_buf(
            engine.mtmd, bytes.data(), bytes.size(), false, opt);
        if (!wrapper.bitmap) {
            throw std::runtime_error("failed to decode image or audio input");
        }
        if (wrapper.video_ctx) {
            throw std::runtime_error("video input is not supported");
        }
        bitmaps.items.push_back(wrapper.bitmap);
    }

    mtmd_input_text text {};
    text.text = prompt.c_str();
    text.text_len = prompt.size();
    text.add_special = true;
    text.parse_special = true;

    mtmd::input_chunks chunks(mtmd_input_chunks_init());
    const auto bitmap_ptrs = bitmaps.c_ptr();
    const int32_t tokenized = mtmd_tokenize(
        engine.mtmd, chunks.ptr.get(), &text, bitmap_ptrs.data(), bitmap_ptrs.size());
    if (tokenized != 0) {
        throw std::runtime_error("failed to tokenize multimodal prompt");
    }

    llama_pos n_past = 0;
    const int32_t evaluated = mtmd_helper_eval_chunks(
        engine.mtmd,
        engine.ctx,
        chunks.ptr.get(),
        n_past,
        0,
        static_cast<int32_t>(llama_n_batch(engine.ctx)),
        true,
        &n_past);
    if (evaluated != 0) {
        throw std::runtime_error("failed to evaluate multimodal prompt");
    }
    return sample_reply(engine, on_piece, prompt_opens_thought(prompt));
}

common_json settings_object(Engine & engine) {
    refresh_runtime_settings(engine);
    common_json out = common_json::object();
    out["model"] = engine.model_id;
    out["name"] = engine.manifest.name;
    out["context"] = static_cast<int>(llama_n_ctx(engine.ctx));
    out["saved"] = engine.settings.context;
    out["max"] = llama_model_n_ctx_train(engine.model);
    out["min"] = kMinContext;
    out["max_tokens"] = engine.settings.max_tokens;
    out["temperature"] = engine.settings.temperature;
    out["top_k"] = engine.settings.top_k;
    out["top_p"] = engine.settings.top_p;
    out["seed"] = engine.settings.seed;
    out["batch"] = engine.settings.batch;
    out["threads"] = engine.settings.threads;
    out["thinking"] = engine.settings.thinking;
    out["vision"] = engine.settings.vision && engine.mtmd && mtmd_support_vision(engine.mtmd);
    out["audio"] = engine.settings.audio && engine.mtmd && mtmd_support_audio(engine.mtmd);
    out["architecture"] = engine.manifest.architecture;
    out["context_max"] = engine.manifest.context_max > 0 ? engine.manifest.context_max : llama_model_n_ctx_train(engine.model);
    return out;
}

std::string settings_json(Engine & engine) {
    return settings_object(engine).dump();
}

bool part_is_kind(const common_json & part, bool image) {
    if (!part.is_object()) return false;
    const std::string type = json_string(part, "type");
    if (image) return type == "image" || type == "image_url" || part.contains("image_url") || part.contains("image");
    return type == "audio" || type == "input_audio" || part.contains("input_audio") || part.contains("audio");
}

bool request_has_kind(const common_json & request, bool image) {
    if (image && request.contains("images") && request.at("images").is_array() && !request.at("images").empty()) return true;
    if (!image && request.contains("audio") && request.at("audio").is_array() && !request.at("audio").empty()) return true;
    if (!request.contains("messages") || !request.at("messages").is_array()) return false;
    for (const auto & message : request.at("messages")) {
        if (!message.is_object() || !message.contains("content")) continue;
        const auto & content = message.at("content");
        if (content.is_array()) {
            for (const auto & part : content) {
                if (part_is_kind(part, image)) return true;
            }
        }
    }
    return false;
}

common_json models_json() {
    common_json out = common_json::object();
    common_json models = common_json::array();
    const std::string active = active_model_id();
    for (const std::string & id : list_model_ids()) {
        common_json item = common_json::object();
        item["id"] = id;
        item["active"] = id == active;
        try {
            const ModelManifest manifest = load_manifest(id);
            item["name"] = manifest.name;
            item["description"] = manifest.description;
            item["architecture"] = manifest.architecture;
            item["parameters"] = manifest.parameters;
            item["quantization"] = manifest.quantization;
            item["context_max"] = manifest.context_max;
            item["vision"] = manifest.vision;
            item["audio"] = manifest.audio;
            item["tools"] = manifest.tools;
            item["thinking"] = manifest.thinking;
        } catch (const std::exception & err) {
            item["name"] = id;
            item["error"] = err.what();
        }
        models.push_back(item);
    }
    out["models"] = models;
    out["active"] = active;
    return out;
}

std::string handle_request(Engine & engine, const std::string & body, const StreamFn & on_piece = {}) {
    const common_json request = common_json::parse(body);
    if (request.contains("action")) {
        const std::string action = request.at("action").get<std::string>();
        if (action == "settings") return settings_json(engine);
        if (action == "set_context") {
            throw std::runtime_error("context is applied by restarting the infer worker");
        }
    }
    refresh_runtime_settings(engine);
    if (!request.contains("messages")) {
        throw std::runtime_error("messages are required");
    }

    std::vector<std::vector<unsigned char>> media;
    common_chat_templates_inputs inputs;
    inputs.messages = parse_messages(request.at("messages"), media);
    if (request.contains("images")) {
        collect_media_list(request.at("images"), media);
    }
    if (request.contains("audio")) {
        collect_media_list(request.at("audio"), media);
    }
    inputs.tools = common_chat_tools_parse_oaicompat(request.contains("tools") ? request.at("tools") : common_json::array());
    inputs.use_jinja = true;
    inputs.enable_thinking = engine.settings.thinking;
    inputs.reasoning_format = COMMON_REASONING_FORMAT_DEEPSEEK;
    inputs.add_generation_prompt = true;

    if (request_has_kind(request, true) && !engine.settings.vision) {
        throw std::runtime_error("vision is off for this model");
    }
    if (request_has_kind(request, false) && !engine.settings.audio) {
        throw std::runtime_error("audio is off for this model");
    }

    const common_chat_params chat = common_chat_templates_apply(engine.templates.get(), inputs);
    const StreamFn sink = request_wants_stream(request) ? on_piece : StreamFn{};
    const std::string raw = media.empty()
        ? generate(engine, chat.prompt.str(), sink)
        : generate_media(engine, chat.prompt.str(), media, sink);

    common_chat_parser_params parser(chat);
    parser.parser = chat.parser;
    parser.generation_prompt = tokenize_for_parse(engine.vocab, chat.generation_prompt);
    const common_chat_msg parsed = common_chat_parse(tokenize_for_parse(engine.vocab, raw), false, parser);

    common_json message = common_json::object();
    message["role"] = "assistant";
    std::string content = parsed.content;
    if (content.find("<|channel>") == std::string::npos && !parsed.reasoning_content.empty()) {
        content = "<|channel>thought\n" + parsed.reasoning_content + "\n<channel|>" + content;
    }
    message["content"] = content;
    if (!parsed.tool_calls.empty()) {
        common_json calls = common_json::array();
        for (const auto & call : parsed.tool_calls) {
            common_json arguments = common_json::parse_no_throw(call.arguments);
            if (arguments.is_discarded()) {
                arguments = common_json::object();
            }
            common_json function = common_json::object();
            function["name"] = call.name;
            function["arguments"] = arguments;
            common_json item = common_json::object();
            item["id"] = call.id.empty() ? call.name : call.id;
            item["type"] = "function";
            item["function"] = function;
            calls.push_back(item);
        }
        message["tool_calls"] = calls;
    }

    common_json out = common_json::object();
    out["model"] = engine.model_id;
    out["message"] = message;
    out["vision"] = engine.mtmd && mtmd_support_vision(engine.mtmd);
    out["audio"] = engine.mtmd && mtmd_support_audio(engine.mtmd);
    return out.dump();
}

bool cmdline_is_worker(pid_t pid) {
    const std::string path = "/proc/" + std::to_string(pid) + "/cmdline";
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    std::string data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    if (data.find("--worker") == std::string::npos) return false;
    return data.find("endpoints/infer/task") != std::string::npos || data.find("/infer/task") != std::string::npos;
}

pid_t read_worker_pid() {
    std::ifstream in(pid_path());
    int pid = 0;
    if (in >> pid && pid > 1 && cmdline_is_worker(static_cast<pid_t>(pid))) {
        return static_cast<pid_t>(pid);
    }
    DIR * dir = ::opendir("/proc");
    if (!dir) return 0;
    pid_t found = 0;
    while (dirent * entry = ::readdir(dir)) {
        if (entry->d_name[0] < '0' || entry->d_name[0] > '9') continue;
        const pid_t pid_value = static_cast<pid_t>(std::strtol(entry->d_name, nullptr, 10));
        if (pid_value > 1 && cmdline_is_worker(pid_value)) {
            found = pid_value;
            break;
        }
    }
    ::closedir(dir);
    return found;
}

void stop_worker() {
    const int lock_fd = ::open(lock_path().c_str(), O_CREAT | O_RDWR, 0644);
    if (lock_fd < 0) throw std::runtime_error("cannot open infer lock");
    if (::flock(lock_fd, LOCK_EX) != 0) {
        ::close(lock_fd);
        throw std::runtime_error("cannot lock infer worker");
    }

    const pid_t pid = read_worker_pid();
    if (pid > 1) {
        ::kill(pid, SIGTERM);
        for (int i = 0; i < 100; ++i) {
            if (::kill(pid, 0) != 0) break;
            ::usleep(100000);
        }
        if (::kill(pid, 0) == 0) {
            ::kill(pid, SIGKILL);
            for (int i = 0; i < 50; ++i) {
                if (::kill(pid, 0) != 0) break;
                ::usleep(100000);
            }
        }
    }

    for (int i = 0; i < 50; ++i) {
        const int fd = connect_worker();
        if (fd < 0) break;
        ::close(fd);
        ::usleep(100000);
    }
    ::unlink(socket_path().c_str());
    ::unlink(pid_path().c_str());
    ::flock(lock_fd, LOCK_UN);
    ::close(lock_fd);
}

std::string ask_worker(const std::string & body) {
    start_worker();
    const int fd = connect_worker();
    if (fd < 0) throw std::runtime_error("infer worker is not reachable");
    if (!send_frame(fd, body)) {
        ::close(fd);
        throw std::runtime_error("infer request failed");
    }
    std::string response;
    const bool ok = recv_frame(fd, response);
    ::close(fd);
    if (!ok) throw std::runtime_error("infer response failed");
    return response;
}

std::string ask_worker_stream(const std::string & body) {
    start_worker();
    const int fd = connect_worker();
    if (fd < 0) throw std::runtime_error("infer worker is not reachable");
    if (!send_frame(fd, body)) {
        ::close(fd);
        throw std::runtime_error("infer request failed");
    }
    while (true) {
        std::string frame;
        if (!recv_frame(fd, frame)) {
            ::close(fd);
            throw std::runtime_error("infer response failed");
        }
        const common_json parsed = common_json::parse_no_throw(frame);
        const bool delta = !parsed.is_discarded() && parsed.contains("delta") && !parsed.contains("message") && !parsed.contains("error");
        if (!delta) {
            ::close(fd);
            return frame;
        }
        std::fwrite(frame.data(), 1, frame.size(), stdout);
        std::fputc('\n', stdout);
        std::fflush(stdout);
    }
}

int read_context_value(const common_json & request) {
    if (!request.contains("context") || !request.at("context").is_number_integer()) {
        throw std::runtime_error("context must be an integer");
    }
    return request.at("context").get<int>();
}

std::string reload_worker(const std::string & failure) {
    stop_worker();
    const std::string next = ask_worker("{\"action\":\"settings\"}");
    const common_json parsed = common_json::parse(next);
    if (parsed.contains("error")) {
        throw std::runtime_error(failure + parsed.at("error").get<std::string>());
    }
    return next;
}

void validate_settings(const ModelSettings & settings, const ModelManifest & manifest, int trained) {
    if (settings.context < kMinContext) {
        throw std::runtime_error("context window must be at least " + std::to_string(kMinContext));
    }
    const int maximum = trained > 0 ? trained : manifest.context_max;
    if (maximum > 0 && settings.context > maximum) {
        throw std::runtime_error("context window cannot exceed the model maximum of " + std::to_string(maximum));
    }
    if (settings.max_tokens < 1 || settings.max_tokens > 8192) {
        throw std::runtime_error("reply length must be from 1 to 8192");
    }
    if (settings.temperature < 0.0 || settings.temperature > 2.0) {
        throw std::runtime_error("temperature must be from 0 to 2");
    }
    if (settings.top_k < 0 || settings.top_k > 1000) {
        throw std::runtime_error("top-k must be from 0 to 1000");
    }
    if (settings.top_p <= 0.0 || settings.top_p > 1.0) {
        throw std::runtime_error("top-p must be greater than 0 and at most 1");
    }
    if (settings.batch < 1 || settings.batch > settings.context) {
        throw std::runtime_error("batch size must be from 1 to the context window");
    }
    if (settings.threads < 0 || settings.threads > 256) {
        throw std::runtime_error("threads must be from 0 to 256");
    }
    if ((settings.vision || settings.audio) && manifest.mmproj.empty()) {
        throw std::runtime_error("this model has no vision or audio projector");
    }
}

ModelSettings merge_settings(ModelSettings settings, const common_json & request) {
    if (request.contains("context")) settings.context = read_context_value(request);
    if (request.contains("max_tokens")) {
        if (!request.at("max_tokens").is_number_integer()) throw std::runtime_error("reply length must be an integer");
        settings.max_tokens = request.at("max_tokens").get<int>();
    }
    if (request.contains("temperature")) {
        if (!request.at("temperature").is_number()) throw std::runtime_error("temperature must be a number");
        settings.temperature = request.at("temperature").get<double>();
    }
    if (request.contains("top_k")) {
        if (!request.at("top_k").is_number_integer()) throw std::runtime_error("top-k must be an integer");
        settings.top_k = request.at("top_k").get<int>();
    }
    if (request.contains("top_p")) {
        if (!request.at("top_p").is_number()) throw std::runtime_error("top-p must be a number");
        settings.top_p = request.at("top_p").get<double>();
    }
    if (request.contains("seed")) {
        if (!request.at("seed").is_number_integer()) {
            throw std::runtime_error("seed must be an integer");
        }
        const long long seed = request.at("seed").get<long long>();
        if (seed < 0) throw std::runtime_error("seed must be zero or greater");
        settings.seed = static_cast<uint32_t>(seed);
    }
    if (request.contains("batch")) {
        if (!request.at("batch").is_number_integer()) throw std::runtime_error("batch size must be an integer");
        settings.batch = request.at("batch").get<int>();
    }
    if (request.contains("threads")) {
        if (!request.at("threads").is_number_integer()) throw std::runtime_error("threads must be an integer");
        settings.threads = request.at("threads").get<int>();
    }
    if (request.contains("thinking")) {
        if (!request.at("thinking").is_boolean()) throw std::runtime_error("thinking must be true or false");
        settings.thinking = request.at("thinking").get<bool>();
    }
    if (request.contains("vision")) {
        if (!request.at("vision").is_boolean()) throw std::runtime_error("vision must be true or false");
        settings.vision = request.at("vision").get<bool>();
    }
    if (request.contains("audio")) {
        if (!request.at("audio").is_boolean()) throw std::runtime_error("audio must be true or false");
        settings.audio = request.at("audio").get<bool>();
    }
    return settings;
}

std::string apply_settings(const common_json & request) {
    const std::string id = active_model_id();
    const ModelManifest manifest = load_manifest(id);
    const ModelSettings previous = load_settings(id, manifest);
    ModelSettings next = merge_settings(previous, request);
    const std::string current = ask_worker("{\"action\":\"settings\"}");
    const common_json running = common_json::parse(current);
    const int trained = running.contains("max") && running.at("max").is_number_integer() ? running.at("max").get<int>() : manifest.context_max;
    validate_settings(next, manifest, trained);
    write_settings_file(id, next);
    if (!load_settings_changed(previous, next)) {
        return ask_worker("{\"action\":\"settings\"}");
    }
    try {
        return reload_worker("could not start the model with those settings: ");
    } catch (const std::exception & err) {
        write_settings_file(id, previous);
        stop_worker();
        try {
            ask_worker("{\"action\":\"settings\"}");
        } catch (...) {
        }
        throw std::runtime_error(std::string("could not start the model with those settings: ") + err.what());
    }
}

std::string apply_context(int context) {
    common_json request = common_json::object();
    request["context"] = context;
    try {
        return apply_settings(request);
    } catch (const std::exception & err) {
        throw std::runtime_error(std::string("could not start the model with that context window: ") + err.what());
    }
}

std::string select_model(const std::string & id) {
    if (!valid_model_id(id)) throw std::runtime_error("model id is invalid");
    load_manifest(id);
    const std::string previous = active_model_id();
    if (id == previous) return ask_worker("{\"action\":\"settings\"}");
    write_active_model(id);
    try {
        return reload_worker("could not load that model: ");
    } catch (const std::exception & err) {
        write_active_model(previous);
        stop_worker();
        try {
            ask_worker("{\"action\":\"settings\"}");
        } catch (...) {
        }
        throw std::runtime_error(std::string("could not load that model: ") + err.what());
    }
}

int run_worker() {
    signal(SIGPIPE, SIG_IGN);
    Engine engine = load_engine();

    {
        std::ofstream out(pid_path(), std::ios::trunc);
        if (out) out << ::getpid() << "\n";
    }

    ::unlink(socket_path().c_str());
    const int server = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (server < 0) throw std::runtime_error("cannot create infer socket");
    sockaddr_un addr {};
    addr.sun_family = AF_UNIX;
    std::snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", socket_path().c_str());
    if (::bind(server, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) != 0) {
        throw std::runtime_error("cannot bind infer socket");
    }
    ::chmod(socket_path().c_str(), 0600);
    if (::listen(server, 8) != 0) {
        throw std::runtime_error("cannot listen on infer socket");
    }
    std::fprintf(stderr, "infer worker ready model=%s vision=%d audio=%d context=%u max=%d\n",
                 engine.model_id.c_str(),
                 engine.mtmd && mtmd_support_vision(engine.mtmd) ? 1 : 0,
                 engine.mtmd && mtmd_support_audio(engine.mtmd) ? 1 : 0,
                 llama_n_ctx(engine.ctx),
                 llama_model_n_ctx_train(engine.model));

    while (true) {
        const int client = ::accept(server, nullptr, nullptr);
        if (client < 0) {
            if (errno == EINTR) continue;
            break;
        }
        std::string request;
        std::string response;
        try {
            if (!recv_frame(client, request)) {
                ::close(client);
                continue;
            }
            std::fprintf(stderr, "infer request bytes=%zu\n", request.size());
            if (body_wants_stream(request)) {
                response = handle_request(engine, request, [&](const std::string & piece) {
                    common_json delta = common_json::object();
                    delta["delta"] = piece;
                    if (!send_frame(client, delta.dump())) {
                        throw std::runtime_error("infer stream write failed");
                    }
                });
            } else {
                response = handle_request(engine, request);
            }
            std::fprintf(stderr, "infer response bytes=%zu\n", response.size());
        } catch (const std::exception & err) {
            response = error_json(err.what());
        }
        send_frame(client, response);
        ::close(client);
    }
    return 0;
}

int run_request() {
    const std::string body = read_stdin();
    if (body.empty()) {
        std::fputs("{\"error\":\"request body must be JSON\"}\n", stdout);
        return 1;
    }
    std::string response;
    try {
        const common_json request = common_json::parse(body);
        if (request.contains("action") && request.at("action").is_string()) {
            const std::string action = request.at("action").get<std::string>();
            if (action == "settings") {
                response = ask_worker(body);
            } else if (action == "models") {
                response = models_json().dump();
            } else if (action == "select") {
                if (!request.contains("model") || !request.at("model").is_string()) {
                    throw std::runtime_error("model is required");
                }
                response = select_model(request.at("model").get<std::string>());
            } else if (action == "set_settings") {
                response = apply_settings(request);
            } else if (action == "set_context") {
                response = apply_context(read_context_value(request));
            } else if (request_wants_stream(request)) {
                response = ask_worker_stream(body);
            } else {
                response = ask_worker(body);
            }
        } else if (request_wants_stream(request)) {
            response = ask_worker_stream(body);
        } else {
            response = ask_worker(body);
        }
    } catch (const std::exception & err) {
        response = error_json(err.what());
    }
    std::fwrite(response.data(), 1, response.size(), stdout);
    std::fputc('\n', stdout);
    const common_json parsed = common_json::parse_no_throw(response);
    return parsed.is_discarded() || parsed.contains("error") ? 1 : 0;
}

}  // namespace

int main(int argc, char ** argv) {
    try {
        if (argc > 1 && std::strcmp(argv[1], "--worker") == 0) {
            return run_worker();
        }
        return run_request();
    } catch (const std::exception & err) {
        std::fprintf(stderr, "%s\n", err.what());
        std::printf("{\"error\":\"%s\"}\n", err.what());
        return 1;
    }
}
