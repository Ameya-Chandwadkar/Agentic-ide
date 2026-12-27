# Using llama.cpp or LM Studio instead of Ollama

LocalPilot talks to any server with an OpenAI-compatible API. In **Settings → Model server** pick the
**llama.cpp server** or **LM Studio** preset (or choose _OpenAI-compatible_ and type the address).
Nothing else changes: the agent, the review list and the Insight panel work the same way.

## llama.cpp (`llama-server`)

```powershell
llama-server -m C:\models\qwen2.5-coder-7b-instruct-q4_k_m.gguf --port 8080 -c 8192 -ngl 99 --jinja
```

- `-c` sets the context window. The server decides it, so LocalPilot's _Context window_ setting only
  controls how much the agent keeps in the prompt; set both to the same value.
- A `llama-server` instance serves **one model**. Every role (planner, coder, reviewer, explainer) uses
  it, so the role-phase pipeline collapses to a plain single-model run, which is also the fastest.
  To use different models per role, run one server per model on different ports and switch the
  address in Settings between tasks, or use Ollama, which swaps models for you.
- Constrained JSON output works through `response_format`; if your build ignores it, the agent's
  repair step still recovers most malformed replies (see the Model I/O debug view).
- For semantic search start a second server with an embedding model:
  `llama-server -m nomic-embed-text-v1.5.Q8_0.gguf --embedding --port 8081`. A single server cannot
  do both, so semantic search is simplest with Ollama.

## LM Studio

Start the local server (Developer tab), load a model, and choose the **LM Studio** preset
(`http://127.0.0.1:1234`). The model name shown in the picker is the one LM Studio has loaded.

## Limits compared with Ollama

| Feature                           | Ollama | llama.cpp / LM Studio |
| --------------------------------- | :----: | :-------------------: |
| Several models, swapped on demand |  yes   |          no           |
| Memory meter of loaded models     |  yes   |          no           |
| Per-request context size          |  yes   |   set on the server   |
| Embeddings (semantic search)      |  yes   |    separate server    |
