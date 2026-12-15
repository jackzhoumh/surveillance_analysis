// A dedicated Worker can receive work immediately. Replay queued messages only after its authenticated script loaded.
{
  const pending = [];
  function start(event) {
    event.stopImmediatePropagation();
    const data = event.data;
    if (!data?.__deskStart && !data?.__deskFailure) {
      pending.push(event);
      return;
    }
    if (data.__deskFailure) throw Error(data.__deskFailure);
    Object.assign(self, {__deskAssets: data.assets});
    data.__deskStart
      .text()
      .then((source) => {
        (0, eval)(source);
        self.removeEventListener('message', start, true);
        for (const msg of pending)
          self.dispatchEvent(new MessageEvent('message', {data: msg.data, ports: [...msg.ports]}));
        pending.length = 0;
      })
      .catch((error) =>
        setTimeout(() => {
          throw error;
        }),
      );
  }
  self.addEventListener('message', start, true);
}
