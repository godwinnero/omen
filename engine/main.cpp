#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <sstream>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>
namespace fs = std::filesystem;
using Args = std::vector<std::string>;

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
    Args a{"kubectl", "--context", "kind-omen"};
    a.insert(a.end(), rest.begin(), rest.end());
    return a;
}

// Each entry is "Kind name [namespace]"
bool resources(const std::string& yaml, std::set<std::string>& out) {
    if (!fs::exists(yaml) || fs::file_size(yaml) == 0) return true;
    std::string list = yaml + ".list";
    int code = run(kube({"create", "--dry-run=client", "-f", yaml, "-o",
        "jsonpath={.kind} {.metadata.name} {.metadata.namespace}{\"\\n\"}"}), list);
    std::ifstream in(list);
    for (std::string line; std::getline(in, line);)
        if (!line.empty()) out.insert(line);
    fs::remove(list);
    return code == 0;
}

Args target(const std::string& verb, const std::string& res) {
    std::istringstream in(res);
    std::string kind, name, ns;
    in >> kind >> name >> ns;
    Args a;
    if (verb == "delete") a = {"delete", kind, name, "--ignore-not-found"};
    else a = {"rollout", "status", kind + "/" + name, "--timeout=120s"};
    if (!ns.empty()) { a.push_back("-n"); a.push_back(ns); }
    return kube(a);
}

int deploy(const std::string& cmd, const std::string& next, const std::string& state) {
    std::set<std::string> now, before;
    if (!resources(next, now) || !resources(state, before)) return 2;

    int diff = now.empty() ? 0 : run(kube({"diff", "-f", next}));
    if (diff > 1) return 2;

    Args gone;
    for (auto& r : before)
        if (!now.count(r)) gone.push_back(r);
    for (auto& r : gone) std::cout << "will delete: " << r << "\n";

    bool changes = diff == 1 || !gone.empty();
    if (!changes) std::cout << "no changes\n";
    if (cmd == "plan") return changes ? 1 : 0;

    if (changes) {
        std::cout << "apply these changes? (yes/no) " << std::flush;
        std::string answer;
        std::getline(std::cin, answer);
        if (answer != "yes") { std::cout << "cancelled\n"; return 1; }
    }
    if (!now.empty() && run(kube({"apply", "-f", next})) != 0) return 2;

    for (auto& r : now) {
        std::string kind = r.substr(0, r.find(' '));
        if (kind != "Deployment" && kind != "StatefulSet" && kind != "DaemonSet") continue;
        if (run(target("rollout", r)) != 0) {
            std::cerr << "rollout failed: " << r << " (state not saved)\n";
            return 2;
        }
    }
    for (auto& r : gone)
        if (run(target("delete", r)) != 0) return 2;

    fs::rename(next, state);
    std::cout << "done, state saved\n";
    return 0;
}

int main(int argc, char** argv) {
    std::string cmd = argc == 3 ? argv[1] : "";
    if (cmd != "plan" && cmd != "apply") {
        std::cerr << "usage: omen plan|apply <file.nero>\n";
        return 2;
    }
    std::string file = argv[2];
    std::string next = file + ".next.yaml";
    int code = 2;
    if (run({"nero", "eval", "--yaml", file}, next) == 0)
        code = deploy(cmd, next, file + ".applied.yaml");
    fs::remove(next);
    return code;
}
