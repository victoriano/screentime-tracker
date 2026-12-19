// Keep launchd's PID, signals and exit status attached to the original job.
#include <stdio.h>
#include <unistd.h>
#ifdef DASHBOARD
#include <spawn.h>
#include <string.h>
extern char **environ;
#endif

int main(int argc, char **argv) {
#ifdef DASHBOARD
    if (argc < 4) return 64;
    pid_t child;
    char *menu[] = {argv[1], NULL};
    int error = posix_spawn(&child, menu[0], NULL, NULL, menu, environ);
    if (error) fprintf(stderr, "ScreenTimeTracker menu: %s\n", strerror(error));
    ++argv;
#endif
    argv[0] = "/bin/zsh";
    execv(argv[0], argv);
    perror("ScreenTimeTracker exec");
    return 127;
}
