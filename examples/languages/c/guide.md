Submit a single `main.c` (C17, WASI Preview 1). Import `catalog.call` to send
`{"fn":"stock","sku":"pencil"}`. The host returns `{"value":7}` or an error.
The program should write its result to stdout and diagnostic text to stderr.
