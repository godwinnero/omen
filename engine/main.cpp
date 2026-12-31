#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <sstream>
#include <string>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>
namespace fs = std::filesystem;
using Args = std::vector<std::string>;
using Set = std::set<std::string>;

std::string context = "kind-omen";
std::string environment;

bool validStateSegment(const std::string& value) {
    if (value.empty() || value.size() > 63 || value == "." || value == "..") return false;
    auto alphanumeric = [](unsigned char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
    };
    if (!alphanumeric(static_cast<unsigned char>(value.front()))) return false;
    return std::all_of(value.begin(), value.end(), [&](unsigned char c) {
        return alphanumeric(c) || c == '.' || c == '_' || c == '-';
    });
}

bool validContextName(const std::string& value) {
    if (value.empty() || value.size() > 1024) return false;
    for (unsigned char c : value) if (c < 0x20 || c == 0x7f) return false;
    return true;
}

std::string contextStateSegment(const std::string& value) {
    if (validStateSegment(value)) return value;
    static const char digits[] = "0123456789abcdef";
    std::string encoded = "~";
    encoded.reserve(1 + value.size() * 2);
    for (unsigned char c : value) {
        encoded.push_back(digits[c >> 4]);
        encoded.push_back(digits[c & 0x0f]);
    }
    return encoded;
}

int run(const Args& args, const std::string& out = "") {
    std::cout << std::flush;
    pid_t pid = fork();
    if (pid == 0) {
        if (!out.empty() && !freopen(out.c_str(), "w", stdout)) _exit(2);
        std::vector<char*> v;
        for (auto& a : args) v.push_back(const_cast<char*>(a.c_str()));
        v.push_back(nullptr);
        execvp(v[0], v.data());
        perror(v[0]);
        _exit(2);
    }
    int status = 0;
    if (pid < 0 || waitpid(pid, &status, 0) < 0 || !WIFEXITED(status)) return 2;
    return WEXITSTATUS(status);
}

Args kube(const Args& rest) {
    Args a{"kubectl", "--context", context};
    a.insert(a.end(), rest.begin(), rest.end());
    return a;
}

std::string slurp(const fs::path& p) {
    std::ifstream in(p);
    std::ostringstream s;
    s << in.rdbuf();
    return s.str();
}

// Write to a temp file, then rename, so state is never half written
void save(const fs::path& p, const std::string& text) {
    fs::path part = p.string() + "." + std::to_string(getpid()) + ".part";
    std::ofstream out(part);
    out << text;
    out.close();
    if (!out) throw std::runtime_error("could not write " + p.string());
    if (chmod(part.c_str(), S_IRUSR | S_IWUSR) != 0) {
        fs::remove(part);
        throw std::runtime_error("could not secure state file " + p.string());
    }
    fs::rename(part, p);
}

void privateDirectory(const fs::path& p, bool secureExisting = true) {
    bool existed = fs::exists(p);
    fs::create_directories(p);
    if (existed && !secureExisting) return;
    if (fs::is_symlink(fs::symlink_status(p)))
        throw std::runtime_error("state directory cannot be a symlink: " + p.string());
    fs::path resolved = fs::weakly_canonical(p);
    if (resolved == resolved.root_path())
        throw std::runtime_error("state directory cannot be the filesystem root");
    if (chmod(resolved.c_str(), S_IRWXU) != 0)
        throw std::runtime_error("could not secure state directory " + p.string());
}

Set lines(const fs::path& p) {
    Set s;
    std::ifstream in(p);
    for (std::string l; std::getline(in, l);)
        if (!l.empty()) s.insert(l);
    return s;
}

std::string query(const fs::path& dir, const std::string& path);

std::string configFormat(const fs::path& source) {
    std::error_code ec;
    auto status = fs::status(source, ec);
    if (ec) return "";
    auto base = source.filename().string();
    if (fs::is_directory(status)) {
        bool kustomize = fs::exists(source / "kustomization.yaml") ||
            fs::exists(source / "kustomization.yml") || fs::exists(source / "kustomization") ||
            fs::exists(source / "Kustomization");
        bool helm = fs::exists(source / "Chart.yaml");
        if (kustomize && helm) return "ambiguous";
        if (helm) return "helm";
        if (kustomize) return "kustomize";
        return "";
    }
    if (!fs::is_regular_file(status)) return "";
    if (base == "Chart.yaml") return "helm";
    std::string lowerBase = base;
    std::transform(lowerBase.begin(), lowerBase.end(), lowerBase.begin(), [](unsigned char c) { return std::tolower(c); });
    if (lowerBase == "kustomization.yaml" || lowerBase == "kustomization.yml" || lowerBase == "kustomization") return "kustomize";
    auto ext = source.extension().string();
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return std::tolower(c); });
    if (ext == ".nero") return "nero";
    if (ext == ".yaml" || ext == ".yml") return "yaml";
    return "";
}

std::string helmReleaseName(std::string name) {
    for (char& c : name) {
        unsigned char byte = static_cast<unsigned char>(c);
        if (byte >= 'A' && byte <= 'Z') c = static_cast<char>(byte - 'A' + 'a');
        else if (c == '.' || c == '_') c = '-';
    }
    if (name.size() > 53) name.resize(53);
    while (!name.empty() && name.back() == '-') name.pop_back();
    return name;
}

int renderConfig(const fs::path& source, const fs::path& output, const fs::path& dir,
                 const std::string& name) {
    std::string format = configFormat(source);
    if (format == "nero") return run({"nero", "eval", "--yaml", source.string()}, output);
    if (format == "yaml") {
        fs::copy_file(source, output, fs::copy_options::overwrite_existing);
        return 0;
    }
    if (format == "ambiguous") {
        std::cerr << "source directory contains both Kustomize and Helm markers; pass a specific source path\n";
        return 2;
    }
    if (format == "kustomize") {
        fs::path directory = fs::is_directory(source) ? source : source.parent_path();
        return run({"kubectl", "--context", context, "kustomize", directory.string()}, output);
    }
    if (format == "helm") {
        fs::path chart = fs::is_directory(source) ? source : source.parent_path();
        std::string ns = query(dir, "{..namespace}");
        if (ns.empty()) ns = "default";
        return run({"helm", "template", helmReleaseName(name), chart.string(), "--namespace", ns, "--include-crds"}, output);
    }
    std::cerr << "unsupported config source; use .nero, .yaml/.yml, a Kustomize directory, or a Helm chart directory\n";
    return 2;
}

std::string join(const Set& s) {
    std::string out;
    for (auto& l : s) out += l + "\n";
    return out;
}

std::string query(const fs::path& dir, const std::string& path) {
    fs::path out = dir / ("query." + std::to_string(getpid()));
    int code = run(kube({"config", "view", "--minify", "-o", "jsonpath=" + path}), out);
    std::string text = slurp(out);
    fs::remove(out);
    if (code != 0) throw std::runtime_error("cannot read context " + context);
    const auto first = text.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return "";
    const auto last = text.find_last_not_of(" \t\r\n");
    return text.substr(first, last - first + 1);
}

// Each entry is "kind.group name namespace"
Set resources(const fs::path& dir, const fs::path& yaml, const std::string& defaultNs) {
    Set result;
    if (!fs::exists(yaml) || fs::file_size(yaml) == 0) return result;
    fs::path out = dir / ("list." + std::to_string(getpid()));
    int code = run(kube({"create", "--dry-run=client", "-f", yaml.string(), "-o",
        "jsonpath={.apiVersion} {.kind} {.metadata.name} {.metadata.namespace}{\"\\n\"}"}), out);
    for (auto& line : lines(out)) {
        std::istringstream in(line);
        std::string api, kind, name, ns;
        in >> api >> kind >> name >> ns;
        std::transform(kind.begin(), kind.end(), kind.begin(), ::tolower);
        auto slash = api.find('/');
        if (slash != std::string::npos) kind += "." + api.substr(0, slash);
        result.insert(kind + " " + name + " " + (ns.empty() ? defaultNs : ns));
    }
    fs::remove(out);
    if (code != 0) throw std::runtime_error("could not list resources in " + yaml.string());
    return result;
}

Args target(const std::string& verb, const std::string& res) {
    std::istringstream in(res);
    std::string kind, name, ns;
    in >> kind >> name >> ns;
    if (verb == "delete")
        return kube({"delete", kind, name, "-n", ns, "--ignore-not-found"});
    return kube({"rollout", "status", kind + "/" + name, "-n", ns, "--timeout=120s"});
}

std::vector<int> versions(const fs::path& dir) {
    std::vector<int> v;
    if (fs::exists(dir / "history"))
        for (auto& e : fs::directory_iterator(dir / "history"))
            if (e.path().extension() == ".yaml") v.push_back(std::stoi(e.path().stem()));
    std::sort(v.begin(), v.end());
    return v;
}

fs::path version(const fs::path& dir, int n) {
    return dir / "history" / (std::to_string(n) + ".yaml");
}

int history(const fs::path& dir) {
    std::string current = slurp(dir / "current.yaml");
    for (int n : versions(dir)) {
        struct stat st{};
        stat(version(dir, n).c_str(), &st);
        char when[32];
        strftime(when, sizeof when, "%Y-%m-%d %H:%M:%S", localtime(&st.st_mtime));
        std::cout << n << "  " << when
                  << (slurp(version(dir, n)) == current ? "  current" : "") << "\n";
    }
    return 0;
}

int deploy(bool planOnly, const fs::path& dir, const fs::path& next,
           const fs::path& legacy, const std::string& source) {
    std::string ns = query(dir, "{..namespace}");
    if (ns.empty()) ns = "default";

    Set now = resources(dir, next, ns);
    Set before = lines(dir / "tracked.list");
    fs::path current = dir / "current.yaml";
    bool fresh = !fs::exists(dir / "tracked.list");
    Set old = resources(dir, fresh ? legacy : current, ns);
    before.insert(old.begin(), old.end());

    int diff = now.empty() ? 0 : run(kube({"diff", "-f", next.string()}));
    if (diff > 1) return 2;

    Set gone;
    for (auto& r : before)
        if (!now.count(r)) gone.insert(r);
    for (auto& r : gone) std::cout << "will delete: " << r << "\n";

    bool changes = diff == 1 || !gone.empty();
    if (!changes) std::cout << "no changes\n";
    if (planOnly) return changes ? 1 : 0;

    if (changes) {
        std::cout << "cluster: " << context << " ("
                  << query(dir, "{.clusters[0].cluster.server}") << ")\n"
                  << "apply these changes? (yes/no) " << std::flush;
        std::string answer;
        std::getline(std::cin, answer);
        if (answer != "yes") { std::cout << "cancelled\n"; return 1; }
    }

    Set all = before;
    all.insert(now.begin(), now.end());
    save(dir / "tracked.list", join(all));
    if (!source.empty()) save(dir / "source", source);
    if (!environment.empty()) save(dir / "environment", environment);

    if (diff == 1 && run(kube({"apply", "-f", next.string()})) != 0) return 2;

    for (auto& r : now) {
        if (r.rfind("deployment.apps ", 0) && r.rfind("statefulset.apps ", 0) &&
            r.rfind("daemonset.apps ", 0)) continue;
        if (run(target("rollout", r)) != 0) {
            std::cerr << "rollout failed: " << r << "\n";
            return 2;
        }
    }
    for (auto& r : gone)
        if (run(target("delete", r)) != 0) return 2;

    std::string text = slurp(next);
    save(current, text);
    save(dir / "tracked.list", join(now));
    auto v = versions(dir);
    if (v.empty() || slurp(version(dir, v.back())) != text) {
        privateDirectory(dir / "history");
        save(version(dir, v.empty() ? 1 : v.back() + 1), text);
    }
    std::cout << "done, state saved\n";
    return 0;
}

int usage() {
    std::cerr << "usage: omen [--context C] [--name N] [--environment ENV] plan|apply|history <config-source>\n"
              << "       omen [--context C] [--name N] [--environment ENV] rollback <config-source> <version>\n";
    return 2;
}

int main(int argc, char** argv) try {
    std::string name;
    Args a;
    for (int i = 1; i < argc; i++) {
        std::string s = argv[i];
        if ((s == "--context" || s == "--name" || s == "--environment") && i + 1 < argc) {
            std::string value = argv[++i];
            if (s == "--context") context = value;
            else if (s == "--name") name = value;
            else environment = value;
        }
        else a.push_back(s);
    }
    if (a.size() < 2) return usage();
    std::string cmd = a[0], file = a[1];
    bool rollback = cmd == "rollback";
    if (a.size() != (rollback ? 3u : 2u)) return usage();
    if (!rollback && cmd != "plan" && cmd != "apply" && cmd != "history") return usage();
    if (name.empty()) name = fs::path(file).stem();
    if (!validContextName(context) || !validStateSegment(name)) {
        std::cerr << "context must be a non-empty kubeconfig context name; app name must be 1–63 letters, numbers, dots, underscores, or hyphens, starting with a letter or number\n";
        return 2;
    }
    if (!environment.empty()) {
        if (!validStateSegment(environment)) {
            std::cerr << "environment must be 1–63 letters, numbers, dots, underscores, or hyphens, starting with a letter or number\n";
            return 2;
        }
        if (setenv("K8S_TARGET_ENV", environment.c_str(), 1) != 0) {
            std::cerr << "could not set target environment\n";
            return 2;
        }
    }

    const char* omenHome = getenv("OMEN_HOME");
    const char* home = getenv("HOME");
    fs::path root = omenHome ? fs::path(omenHome) : fs::path(home ? home : ".") / ".omen";
    fs::path contextDir = root / contextStateSegment(context);
    fs::path dir = contextDir / name;
    privateDirectory(root, false);
    privateDirectory(contextDir);
    privateDirectory(dir);

    // Refuse to share state between two different configs
    std::string source = fs::weakly_canonical(file).string();
    std::string known = slurp(dir / "source");
    if (!known.empty() && known != source && fs::exists(known)) {
        std::cerr << "name '" << name << "' belongs to " << known << ", use --name\n";
        return 2;
    }
    if (cmd == "history") return history(dir);

    if (cmd != "plan") {
        int fd = open((dir / "lock").c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600);
        if (fd < 0) {
            std::cerr << "could not open state lock for " << name << "\n";
            return 2;
        }
        if (fchmod(fd, S_IRUSR | S_IWUSR) != 0) {
            std::cerr << "could not secure state lock for " << name << "\n";
            close(fd);
            return 2;
        }
        if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
            std::cerr << "another omen run holds the lock for " << name << "\n";
            close(fd);
            return 2;
        }
    }

    fs::path next = dir / ("next." + std::to_string(getpid()) + ".yaml");
    int code = 2;
    if (rollback) {
        fs::path old = version(dir, std::stoi(a[2]));
        if (!fs::exists(old)) { std::cerr << "no such version\n"; return 2; }
        fs::copy_file(old, next, fs::copy_options::overwrite_existing);
        code = deploy(false, dir, next, file + ".applied.yaml", "");
    } else {
        int rendered = renderConfig(source, next, dir, name);
        if (rendered == 0) code = deploy(cmd == "plan", dir, next, file + ".applied.yaml", source);
        else code = rendered;
    }
    fs::remove(next);
    return code;
} catch (const std::exception& e) {
    std::cerr << "error: " << e.what() << "\n";
    return 2;
}
