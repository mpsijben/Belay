import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AcpEye } from '../../src/eyes/providers/acp.js';

const scriptedEye = fileURLToPath(new URL('./scripted-eye-agent.mjs', import.meta.url));
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

/** The scripted eye reads its behavior from process.env, inherited at spawn. */
function makeEye(): AcpEye {
  return new AcpEye([process.execPath, scriptedEye], { cwd: projectRoot, stderr: new PassThrough() });
}

describe('AcpEye (deep eye over a real subprocess)', () => {
  it('initializes lazily, reviews, and reuses the session across reviews', async () => {
    process.env.EYE_RESPONSES = JSON.stringify([
      '[{"severity":"warning","description":"round one finding: tokens never expire"}]',
      'NONE',
    ]);
    const eye = makeEye();
    try {
      const first = await eye.review('review this turn', { timeoutMs: 5000 });
      expect(first).toContain('round one finding');
      const second = await eye.review('re-check after correction', { timeoutMs: 5000 });
      expect(second).toBe('NONE');
    } finally {
      eye.dispose();
      delete process.env.EYE_RESPONSES;
    }
  });

  it('serves fs reads but refuses writes — eyes are read-only', async () => {
    process.env.EYE_RESPONSES = '["NONE"]';
    process.env.EYE_TEST_FS = '1';
    const eye = makeEye();
    try {
      const text = await eye.review('probe the fs surface', { timeoutMs: 5000 });
      expect(text).toContain('read=ok');
      expect(text).toContain('write=refused');
    } finally {
      eye.dispose();
      delete process.env.EYE_RESPONSES;
      delete process.env.EYE_TEST_FS;
    }
  });

  it('fails the review (not the proxy) when the eye agent cannot start', async () => {
    const eye = new AcpEye(['/nonexistent/eye-agent'], { stderr: new PassThrough() });
    await expect(eye.review('anything', { timeoutMs: 3000 })).rejects.toThrow();
    eye.dispose();
  });

  it('times out a hung review instead of wedging', async () => {
    process.env.EYE_RESPONSES = '["NONE"]';
    // An "agent" that never answers prompts: handles init/new only.
    const eye = new AcpEye(
      [
        process.execPath,
        '-e',
        `let b='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))!==-1){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);
          if(m.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}})+'\\n');
          if(m.method==='session/new')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{sessionId:'s'}})+'\\n');
        }})`,
      ],
      { stderr: new PassThrough() },
    );
    try {
      await expect(eye.review('hangs forever', { timeoutMs: 200 })).rejects.toThrow(/timed out/);
    } finally {
      eye.dispose();
      delete process.env.EYE_RESPONSES;
    }
  });
});
