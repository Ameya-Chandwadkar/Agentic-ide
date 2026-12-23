#!/usr/bin/env node
// A tiny scripted stand-in for Ollama, for demos, UI development and the manual test.
// It serves one fake model and replies to the agent with a fixed plan: read add.js, fix the
// operator with edit_diff, finish. No real model is involved, so use it only with the demo project
// created by `node scripts/dev/make-demo-project.mjs`.
//
//   node scripts/dev/mock-ollama.mjs [port]      (default port 11434; stop real Ollama first)
import http from 'node:http';

const port = Number(process.argv[2] ?? 11434);
const MODEL = 'mock-coder:3b';
const loaded = new Set();
const GB = 1024 ** 3;

const env = (obj) => JSON.stringify(obj);
const tool = (name, args, thought) => env({ thought, action: { tool: name, args } });
const final = (text, thought = 'Finished.') => env({ thought, action: { final: text } });

function reply(body) {
  const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
  const assistantTurns = body.messages.filter((m) => m.role === 'assistant').length;
  const schema = JSON.stringify(body.format ?? {});

  // Insight explainer (JSON schema with what/how/why).
  if (schema.includes('"what"') && schema.includes('"why"')) {
    return env({
      where: [{ path: 'add.js', start_line: 2, end_line: 2 }],
      what: 'add() now returns the sum of its arguments.',
      how: 'The subtraction operator in the return statement was replaced with addition.',
      why: 'The task reported that add(2, 3) returned -1 instead of 5.',
    });
  }
  if (/ROLE: planner/.test(system)) {
    return assistantTurns === 0
      ? tool('read_file', { path: 'add.js' }, 'Look at add.js first.')
      : final('1. In add.js, change the operator in add() from - to +.\n2. Run the tests.');
  }
  if (/ROLE: reviewer/.test(system)) return final('APPROVE');

  switch (assistantTurns) {
    case 0:
      return tool('read_file', { path: 'add.js' }, 'I need to see add.js before editing it.');
    case 1:
      return tool(
        'edit_diff',
        { path: 'add.js', blocks: [{ search: '  return a - b;', replace: '  return a + b;' }] },
        'add() subtracts instead of adding; fix the operator.',
      );
    default:
      return final('Fixed add() in add.js: it now returns a + b.');
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

http
  .createServer(async (req, res) => {
    try {
      const url = req.url ?? '';
      if (url === '/api/tags') {
        return json(res, {
          models: [
            {
              name: MODEL,
              size: 1.8 * GB,
              details: { family: 'qwen2', parameter_size: '7B', quantization_level: 'Q4_K_M' },
            },
          ],
        });
      }
      if (url === '/api/show')
        return json(res, { capabilities: ['completion'], details: { family: 'qwen2' } });
      if (url === '/api/ps') {
        return json(res, {
          models: [...loaded].map((name) => ({ name, size: 1.8 * GB, size_vram: 0 })),
        });
      }
      if (url === '/api/generate') {
        const body = await readBody(req);
        if (body.keep_alive === 0) loaded.delete(body.model);
        else loaded.add(body.model);
        return json(res, { done: true });
      }
      if (url === '/api/chat') {
        const body = await readBody(req);
        loaded.add(body.model ?? MODEL);
        const text = reply(body);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        // Stream in small pieces so the UI shows live output.
        for (let i = 0; i < text.length; i += 24) {
          res.write(
            `${JSON.stringify({ message: { role: 'assistant', content: text.slice(i, i + 24) }, done: false })}\n`,
          );
          await new Promise((r) => setTimeout(r, 25));
        }
        res.end(
          `${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: text.length / 4 })}\n`,
        );
        return;
      }
      json(res, { error: 'not found' }, 404);
    } catch (err) {
      json(res, { error: String(err) }, 500);
    }
  })
  .listen(port, '127.0.0.1', () =>
    console.log(`mock Ollama on http://127.0.0.1:${port} (model ${MODEL})`),
  );
