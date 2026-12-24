export async function activate(api) {
  let n = 0;
  api.events.emit('status', { n, version: api.manifest.version }, { retain: true });
  api.subscriptions.push(
    api.routes.register({
      method: 'POST',
      path: 'bump',
      writes: false,
      handler: () => {
        n += 1;
        api.events.emit('status', { n, version: api.manifest.version }, { retain: true });
        return { n };
      },
    }),
  );
}
