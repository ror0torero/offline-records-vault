const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export function requestOperation(method, path) {
  if (path === '/api/sync') return method === 'GET' ? 'sync_read' : method === 'POST' ? 'sync_write' : null;
  if (path === '/api/session') {
    if (method === 'GET') return 'session_read';
    if (method === 'POST') return 'session_start';
    if (method === 'DELETE') return 'session_end';
  }
  if (method === 'GET' && path.endsWith('/history') && path.startsWith('/api/records/')) return 'record_history';
  if (path.startsWith('/api/records/') && path.endsWith('/attachments')) {
    if (method === 'GET') return 'attachments_list';
    if (method === 'POST') return 'attachment_start';
  }
  if (path.startsWith('/api/attachments/')) {
    if (method === 'GET') return 'attachment_download';
    if (method === 'PUT') return 'attachment_chunk';
    if (method === 'DELETE') return 'attachment_discard';
    if (method === 'POST') return 'attachment_complete';
  }
  return null;
}

export function createMetrics() {
  const operations = new Map();

  function observe(operation, status, seconds) {
    if (!operation) return;
    const statusClass = Math.floor(status / 100) + 'xx';
    const key = operation + '/' + statusClass;
    if (!operations.has(key)) {
      operations.set(key, { operation, statusClass, count: 0, sum: 0, bins: buckets.map(() => 0) });
    }
    const entry = operations.get(key);
    entry.count += 1;
    entry.sum += seconds;
    for (let i = 0; i < buckets.length; i += 1) {
      if (seconds <= buckets[i]) entry.bins[i] += 1;
    }
  }

  function serialize() {
    const lines = [
      '# HELP vault_http_request_duration_seconds HTTP request duration for completed data requests.',
      '# TYPE vault_http_request_duration_seconds histogram',
    ];
    const name = 'vault_http_request_duration_seconds';
    for (const { operation, statusClass, count, sum, bins } of operations.values()) {
      const labels = 'operation="' + operation + '",status_class="' + statusClass + '"';
      for (const [index, edge] of buckets.entries()) {
        lines.push(name + '_bucket{' + labels + ',le="' + edge + '"} ' + bins[index]);
      }
      lines.push(name + '_bucket{' + labels + ',le="+Inf"} ' + count);
      lines.push(name + '_sum{' + labels + '} ' + sum);
      lines.push(name + '_count{' + labels + '} ' + count);
    }
    return lines.join('\n') + '\n';
  }

  return { observe, serialize };
}
