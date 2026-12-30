#include <cstdio>
#include <filesystem>
#include <iostream>
#include <string>
#include <unistd.h>
namespace fs = std::filesystem;

int main(int argc, char** argv) {
    std::string cmd = argc == 3 ? argv[1] : "";
    if (cmd != "plan" && cmd != "apply") {
        std::cerr << "usage: omen plan|apply <file.nero>\n";
        return 2;
    }
    std::string file = argv[2];
    std::string state = file + ".applied.nero";

    if (cmd == "apply") {
        std::error_code ec;
        fs::copy_file(file, state, fs::copy_options::overwrite_existing, ec);
        if (ec) { std::cerr << ec.message() << "\n"; return 2; }
        std::cout << "state saved (nothing deployed)\n";
        return 0;
    }
    if (!fs::exists(state)) {
        std::cout << "no saved state, everything is new:\n" << std::flush;
        execlp("nero", "nero", "eval", file.c_str(), (char*)nullptr);
    } else {
        execlp("nero", "nero", "diff", state.c_str(), file.c_str(), (char*)nullptr);
    }
    std::perror("could not run nero");
    return 2;
}
