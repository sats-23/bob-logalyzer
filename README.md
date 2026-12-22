# Bob Logalyzer

Upload log files from several components of one system and get a root-cause analysis: which component actually failed, and which files only show downstream symptoms.

Two analysis backends are supported:

| Backend | How it works | You need |
|---|---|---|
| **IBM Bob** | Runs the Bob Shell CLI (`bob run`) in a throwaway workspace containing your logs | A Bob API key and the `bob` CLI |
| **vLLM** | Sends the logs to an OpenAI-compatible `/chat/completions` endpoint | A vLLM endpoint URL and model name |

The server has no dependencies beyond Node.js. API keys and logs are sent per request and are never stored or logged.

## Quick start

### Option A: local

Requirements: Node.js 20 or later. For the Bob backend, also install Bob Shell (see [Install and set up Bob Shell](https://bob.ibm.com/docs/shell/getting-started/install-and-setup)). The Dockerfile uses `npm install -g @ibm/bob`.

```bash
npm start
# Log analyzer: http://127.0.0.1:3000
```

Open <http://127.0.0.1:3000>, drop in your log files, choose a backend, and click analyze.

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `BOB_BIN` | `bob` | Path to the Bob CLI if it is not on `PATH` |
| `VLLM_MAX_CHARS_PER_FILE` | `40000` | Per-file size limit for vLLM. Larger files keep their head (25%) and tail (75%). |

### Option B: Docker

The image includes the Bob CLI.

```bash
docker build -t bob-logalyzer .
docker run --rm -p 3000:3000 bob-logalyzer
```

Open <http://localhost:3000>. If your vLLM server runs on the Docker host, use `http://host.docker.internal:8000/v1` as the endpoint (Docker Desktop). On Linux, add `--add-host=host.docker.internal:host-gateway` to `docker run`.

### Tests

```bash
npm test
```

## Using the Bob backend

### Generate a Bob API key

1. Go to <https://bob.ibm.com/admin/apikeys> and log in.
2. Open your subscription instance and go to the API key management section.
3. Create a new API key. **Set the Scope to `Inference`.**
4. Copy the key right away. It cannot be shown again. Never commit it or share it.

If your key is of type *general* rather than *Inference*, Bob Shell also needs `--team-id <team-id>`. This app does not pass that flag, so use an Inference key.

### Run an analysis

In the web UI, choose **Bob**, paste the key into **Bob API key (Inference scope)**, and analyze. The key is passed to the CLI as the `BOB_API_KEY` environment variable for that single run.

To check the CLI and key outside the app:

```bash
export BOB_API_KEY="your-api-key-here"
bob run "say hello"
```

Under the hood the app runs Bob in `ask` mode inside a temporary directory with MCP, subagents and command execution disabled. The directory is deleted afterwards. Runs time out after 5 minutes.

## Using the vLLM backend

Start vLLM with its OpenAI-compatible server, for example:

```bash
vllm serve meta-llama/Llama-3.1-70B-Instruct --port 8000
# optional: --api-key <token> to require authentication
```

In the web UI, fill in the Option 2 fields and click **Analyze with vLLM**:

| Field | Example | Notes |
|---|---|---|
| Endpoint base URL | `http://host:8000/v1` | `/chat/completions` is appended automatically if missing |
| Model name | `meta-llama/Llama-3.1-70B-Instruct` | Must match the model name vLLM serves. See `GET /v1/models`. |
| Bearer token | *(optional)* | Sent as `Authorization: Bearer <token>`. Only needed if vLLM was started with `--api-key`. |

Test the endpoint directly:

```bash
curl http://host:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"meta-llama/Llama-3.1-70B-Instruct","messages":[{"role":"user","content":"ping"}]}'
```

The vLLM backend inlines the log text into one prompt, so the model's context window limits how much it can see. Large files are truncated, and the response lists a warning for each one.

## HTTP API

Both endpoints accept `POST` with a JSON body and return `{ text, stats, warnings }`. `text` is the Markdown analysis.

```bash
# Bob
curl -s localhost:3000/api/analyze/bob -d '{
  "apiKey": "…",
  "files": [{"name": "db.log", "content": "…"}, {"name": "api.log", "content": "…"}]
}'

# vLLM
curl -s localhost:3000/api/analyze/vllm -d '{
  "endpoint": "http://host:8000/v1",
  "model": "meta-llama/Llama-3.1-70B-Instruct",
  "token": "optional",
  "files": [{"name": "db.log", "content": "…"}]
}'
```

Request bodies are limited to 50 MB. The server does not authenticate callers and binds to `127.0.0.1` by default. Put it behind authentication before exposing it on a network.

## Extending: auto-analyze on crash

[`analyzer.js`](analyzer.js) has no HTTP code. `analyzeWithBob` and `analyzeWithVllm` can be called from any process, so a crash trigger needs only three pieces: detect the crash, collect the logs, call the analyzer.

```mermaid
flowchart LR
    A[Service crash / non-zero exit / alert] --> B[Crash hook]
    B --> C[Collect recent logs from each component]
    C --> D["analyzeWithBob() or analyzeWithVllm()"]
    D --> E[Post Markdown result to Slack / ticket / email]
```

### 1. Detect the crash

Pick whichever signal your platform already emits:

- **systemd:** `OnFailure=logalyzer-trigger@%n.service` on the unit
- **Kubernetes:** a watcher on pod `CrashLoopBackOff`/`OOMKilled` events
- **Process supervisor or wrapper:** run the app as a child process and react to a non-zero exit
- **Alerting:** a Prometheus Alertmanager or PagerDuty webhook that calls your hook

### 2. Collect logs

Gather the last N minutes from every related component (`journalctl --since`, `kubectl logs --previous`, files under `/var/log`). Include all components, not only the one that crashed. Cross-component timestamps are how the analyzer separates cause from symptom.

### 3. Call the analyzer

A minimal hook, saved as `crash-hook.js` next to `analyzer.js`:

```js
import { readFile } from 'node:fs/promises';
import { analyzeWithBob, analyzeWithVllm } from './analyzer.js';

const paths = process.argv.slice(2); // e.g. node crash-hook.js /var/log/api.log /var/log/db.log
const files = await Promise.all(
  paths.map(async (p) => ({ name: p, content: (await readFile(p, 'utf8')).slice(-200_000) })),
);

const result = process.env.VLLM_ENDPOINT
  ? await analyzeWithVllm({ endpoint: process.env.VLLM_ENDPOINT, model: process.env.VLLM_MODEL, token: process.env.VLLM_TOKEN, files })
  : await analyzeWithBob({ apiKey: process.env.BOB_API_KEY, files });

console.log(result.text); // or POST it to Slack, Jira, email...
```

### Practical notes

- **Secrets:** read `BOB_API_KEY` or the vLLM token from your secret store. Do not put them in unit files or images.
- **Data sensitivity:** logs may contain PII and credentials. Redact before sending them to Bob. Use the vLLM backend with a self-hosted model if logs must not leave your network.
- **Alert storms:** debounce or deduplicate triggers per service, so a crash loop causes one analysis and not hundreds.
- **Size limits:** trim each log to the window around the crash. The vLLM path truncates at `VLLM_MAX_CHARS_PER_FILE` per file.
- **Alternative:** to reuse the running server, have the hook `POST` the same JSON to `/api/analyze/bob` or `/api/analyze/vllm`.
