import assert from 'node:assert/strict';

export function packedMcp(origin, token, timeoutMs) {
  let seq = 0;
  return async function mcp(name, args, agent = 'first') {
    const response = await fetch(origin + '/mcp', { method:'POST', signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
      headers:{ authorization:'Bearer ' + token, 'x-ozwell-user-id':'packaged-owner', 'x-ozwell-agent-name':agent,
        accept:'application/json, text/event-stream', 'content-type':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0', id:++seq, method:'tools/call', params:{ name, arguments:args } }) });
    assert.equal(response.status, 200);
    const body = await response.text();
    const data = body.startsWith('{') ? body : body.split(/\r?\n/).find(line=>line.startsWith('data: '))?.slice(6);
    assert(data, 'missing MCP response for ' + name);
    const rpc = JSON.parse(data);
    assert(!rpc.error, 'MCP protocol error on ' + name);
    return rpc.result;
  };
}

export const mcpValue = result => {
  if (result.isError) throw Error('MCP call failed: ' + result.content[0].text.replace(/https?:\/\/\S+/g, '[address]').slice(0,240));
  return JSON.parse(result.content[0].text);
};
