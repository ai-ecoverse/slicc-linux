#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#if defined(__x86_64__)
#define ARCH "x86-64"
#else
#define ARCH "aarch64"
#endif

static volatile sig_atomic_t caught;

static void on_signal(int sig) { caught = sig; }

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "hello";
  if (!strcmp(mode, "hello")) {
    printf("hello from %s linux, %d args\n", ARCH, argc - 1);
    return 0;
  }
  if (!strcmp(mode, "exit")) return argc > 2 ? atoi(argv[2]) : 0;
  if (!strcmp(mode, "cat")) {
    char buf[4096];
    ssize_t n;
    while ((n = read(0, buf, sizeof buf)) > 0) {
      if (write(1, buf, n) != n) return 1;
    }
    return n < 0 ? 1 : 0;
  }
  if (!strcmp(mode, "args")) {
    for (int i = 0; i < argc; i++) printf("%d=%s\n", i, argv[i]);
    return 0;
  }
  if (!strcmp(mode, "env")) {
    const char *value = getenv(argc > 2 ? argv[2] : "HOME");
    printf("%s\n", value ? value : "(unset)");
    return 0;
  }
  if (!strcmp(mode, "pwd")) {
    char buf[4096];
    puts(getcwd(buf, sizeof buf) ? buf : "(none)");
    return 0;
  }
  if (!strcmp(mode, "ids")) {
    printf("uid=%d gid=%d\n", (int)getuid(), (int)getgid());
    return 0;
  }
  if (!strcmp(mode, "tty")) {
    struct winsize ws = {0};
    int tty = isatty(0) && isatty(1);
    if (tty) ioctl(1, TIOCGWINSZ, &ws);
    printf("tty=%d cols=%d rows=%d\n", tty, ws.ws_col, ws.ws_row);
    return 0;
  }
  if (!strcmp(mode, "stderr")) {
    fprintf(stderr, "to stderr\n");
    printf("to stdout\n");
    return 3;
  }
  if (!strcmp(mode, "sleep")) {
    int seconds = argc > 2 ? atoi(argv[2]) : 600;
    printf("sleeping %d\n", seconds);
    fflush(stdout);
    sleep(seconds);
    return 0;
  }
  if (!strcmp(mode, "trap")) {
    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    printf("trapping\n");
    fflush(stdout);
    while (!caught) pause();
    printf("caught %d\n", (int)caught);
    return 42;
  }
  if (!strcmp(mode, "kill")) {
    raise(argc > 2 ? atoi(argv[2]) : SIGTERM);
    return 0;
  }
  fprintf(stderr, "elf-tool: unknown mode %s\n", mode);
  return 2;
}
