#include <stdio.h>

__attribute__((import_module("catalog"), import_name("call")))
extern int call(const char *request, int length, char *reply, int capacity);

int main(void) {
    static const char request[] = "{\"fn\":\"stock\",\"sku\":\"pencil\"}";
    char reply[1024];
    int n = call(request, sizeof request - 1, reply, sizeof reply);
    if (n <= 0 || (size_t)n > sizeof reply) return 1;
    return fwrite(reply, 1, n, stdout) == (size_t)n ? 0 : 1;
}
