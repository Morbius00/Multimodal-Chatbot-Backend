/** Minimal SMTP sink for tests: accepts any mail, keeps it in memory (no TLS, no auth required). */
import net from 'node:net';

export interface Mail { from: string; to: string[]; data: string }
export const mailbox: Mail[] = [];

export function startMockSmtp(port: number): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buf = '';
    let inData = false;
    let cur: Mail = { from: '', to: [], data: '' };
    const reply = (s: string) => socket.write(s + '\r\n');
    reply('220 mock-smtp ready');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end === -1) return;
          cur.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          mailbox.push(cur);
          cur = { from: '', to: [], data: '' };
          inData = false;
          reply('250 OK queued');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') reply('250 mock-smtp');
        else if (cmd === 'MAIL') { cur.from = line.slice(10).replace(/[<>]/g, '').trim(); reply('250 OK'); }
        else if (cmd === 'RCPT') { cur.to.push(line.slice(8).replace(/[<>]/g, '').trim()); reply('250 OK'); }
        else if (cmd === 'DATA') { inData = true; reply('354 go ahead'); }
        else if (cmd === 'QUIT') { reply('221 bye'); socket.end(); }
        else reply('250 OK');
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
