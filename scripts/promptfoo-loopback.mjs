import { Server } from 'node:http';

process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
process.channel?.unref();
const listen = Server.prototype.listen;
Server.prototype.listen = function (port, callback, ...rest) {
  if (port !== 0 || typeof callback !== 'function' || rest.length) return listen.apply(this, arguments);
  Server.prototype.listen = listen;
  this.once('listening', () => process.send?.({ service: 'promptfoo', port: this.address().port }));
  return listen.call(this, port, '127.0.0.1', callback);
};
