// A minimal mdv plugin: one route that counts greetings, and a retained
// event that tells every open page the current count.
let count = 0;

export async function activate(api) {
  const publish = () => api.events.emit('count', { count, greeting: api.options.greeting ?? 'Hello' }, { retain: true });
  publish();

  api.subscriptions.push(
    api.routes.register({
      method: 'POST',
      path: 'greet',
      writes: false,
      handler: ({ body }) => {
        if (body.name !== undefined && typeof body.name !== 'string') {
          throw Object.assign(new Error('name must be a string'), { status: 400 });
        }
        count += 1;
        publish();
        api.host.notify('greeted', { name: body.name ?? null, count });
        return { count };
      },
    }),
    api.routes.register({ method: 'GET', path: 'count', handler: () => ({ count }) }),
  );
}
