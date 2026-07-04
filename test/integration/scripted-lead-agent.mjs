// A scripted LEAD agent for end-to-end supervision tests.
//
// On the editor's session/prompt it "writes" a buggy file (edit tool call
// with a diff) and ends the turn. On a Belay correction prompt (id starts
// with "belay:") it "fixes" the file and ends that prompt.

let buffered = '';

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function update(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

function handle(message) {
  switch (message.method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      return;
    case 'session/new':
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'sess_e2e' } });
      return;
    case 'session/prompt': {
      const sessionId = message.params.sessionId;
      const isCorrection = typeof message.id === 'string' && message.id.startsWith('belay:');
      if (isCorrection) {
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'fix_1',
          title: 'Fix session expiry',
          kind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: 'session.py', oldText: 'tokens = {}', newText: 'tokens = TTLCache(ttl=3600)' }],
        });
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Added token expiry as requested.' },
        });
      } else {
        update(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Implementing session handling.' },
        });
        update(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'edit_1',
          title: 'Write session.py',
          kind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: 'session.py', oldText: null, newText: 'tokens = {}' }],
        });
      }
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
    if (line.trim().length > 0) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
