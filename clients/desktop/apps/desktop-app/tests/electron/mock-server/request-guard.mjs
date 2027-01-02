function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES_IN_FLIGHT = 64 * 1024 * 1024;
let bodyBytesInFlight = 0;

function limitBodyBytesInFlight(request, response, log) {
  const emit = request.emit.bind(request);
  let bytes = 0;
  let openSides = 2;
  const releaseWhenBothClose = () => {
    openSides -= 1;
    if (openSides === 0) bodyBytesInFlight -= bytes;
  };
  request.once('close', releaseWhenBothClose);
  response.once('close', releaseWhenBothClose);
  request.emit = (event, ...args) => {
    if (event === 'data') {
      const size = Buffer.byteLength(args[0]);
      if (
        bytes + size > MAX_BODY_BYTES ||
        bodyBytesInFlight + size > MAX_BODY_BYTES_IN_FLIGHT
      ) {
        log(
          `[mock-server] dropped ${request.method} ${request.url}: a request may hold ${MAX_BODY_BYTES} body bytes and all open requests ${MAX_BODY_BYTES_IN_FLIGHT}`,
        );
        request.destroy();
        return false;
      }
      bytes += size;
      bodyBytesInFlight += size;
    }
    return emit(event, ...args);
  };
}

export function guardRequestHandler(handler, log = console.error) {
  return (request, response) => {
    limitBodyBytesInFlight(request, response, log);
    Promise.resolve()
      .then(() => handler(request, response))
      .catch((error) => {
        try {
          const failed = `[mock-server] ${request.method} ${request.url} failed`;
          if (response.writableEnded) {
            log(`${failed} after its response ended:`, error);
            return;
          }
          if (response.headersSent) {
            log(`${failed} after sending headers; closing it:`, error);
            response.destroy();
            return;
          }
          log(`${failed}; answering 500:`, error);
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: `Mock server route failed: ${describeError(error)}`,
            }),
          );
        } catch {
          response.destroy();
        }
      });
  };
}
