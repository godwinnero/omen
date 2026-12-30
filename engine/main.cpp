#include <filesystem>
#include <iostream>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>
namespace fs = std::filesystem;

int run(std::vector<const char*> args, const char* out = nullptr) {
    args.push_back(nullptr);
    pid_t pid = fork();
    if (pid == 0) {
        if (out && !freopen(out, "w", stdout)) _exit(2);
        execvp(args[0], const_cast<char* const*>(args.data()));
        perror(args[0]);
        _exit(2);
    }
    int status = 0;
    if (pid < 0 || waitpid(pid, &status, 0) < 0 || !WIFEXITED(status)) return 2;
    return WEXITSTATUS(status);
}

int main(int argc, char** argv) {
    std::string cmd = argc == 3 ? argv[1] : "";
    if (cmd != "plan" && cmd != "apply") {
        std::cerr << "usage: omen plan|apply <file.nero>\n";
        return 2;
    }
    std::string state = std::string(argv[2]) + ".applied.yaml";
    std::string next = std::string(argv[2]) + ".next.yaml";

    if (run({"nero", "eval", "--yaml", argv[2]}, next.c_str()) != 0) {
        fs::remove(next);
        return 2;
    }
    if (cmd == "apply") {
        if (run({"kubectl", "--context", "kind-omen", "apply", "-f", next.c_str()}) != 0) return 2;
        fs::rename(next, state);
        std::cout << "applied, state saved\n";
        return 0;
    }
    std::string old = fs::exists(state) ? state : "/dev/null";
    int code = run({"diff", "-u", old.c_str(), next.c_str()});
    fs::remove(next);
    if (code == 0) std::cout << "no changes\n";
    return code;
}
