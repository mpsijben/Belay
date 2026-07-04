// A minimal scripted ACP agent used as a fake DEEP EYE in tests.
//
// Configuration via env:
//   EYE_RESPONSES     JSON array of review texts; one is consumed per
//                     session/prompt (the last repeats when exhausted).
//   EYE_TEST_FS=1     Before answering the first prompt, exercise the client
//                     fs surface: read package.json (should succeed) and try
//                     to write (should be refused); report both outcomes.

const responses = JSON.parse(process.env.EYE_RESPONSES ?? '["NONE"]');
let promptCount = 0;

let buffered = '';
let nextClientRequestId = 1000;
const pendingClientRequests = new Map();

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function requestClient(method, params) {
  const id = nextClientRequestId++;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    const resolve = pendingClientRequests.get(message.id);
    if (resolve) {
      pendingClientRequests.delete(message.id);
      resolve(message);
    }
    return;
  }

  switch (message.method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      return;
    case 'session/new':
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'eye_session' } });
      return;
    case 'session/prompt': {
      let text = responses[Math.min(promptCount, responses.length - 1)];
      promptCount++;

      if (process.env.EYE_TEST_FS === '1' && promptCount === 1) {
        const read = await requestClient('fs/read_text_file', { sessionId: 'eye_session', path: 'package.json' });
        const write = await requestClient('fs/write_text_file', {
          sessionId: 'eye_session',
          path: 'package.json',
          content: 'overwritten',
        });
        const readOk = read.result && typeof read.result.content === 'string' && read.result.content.includes('"name"');
        const writeRefused = Boolean(write.error);
        text = JSON.stringify([
          {
            severity: 'info',
            description: `fs probe: read=${readOk ? 'ok' : 'FAILED'} write=${writeRefused ? 'refused' : 'ALLOWED?!'}`,
          },
        ]);
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        },
      });
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      return;
    }
    default:
      if (message.id !== undefined) {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } });
      }
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let newlineAt;
  while ((newlineAt = buffered.indexOf('\n')) !== -1) {
    const line = buffered.slice(0, newlineAt);
    buffered = buffered.slice(newlineAt + 1);
    if (line.trim().length > 0) void handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
