// Records what the page did with it on window.__probe, for the browser tests.
const probe = (window.__probe = { resolved: [], events: [], late: [], states: [], docs: [], self: null, visibility: [] });

export async function activate(ctx) {
  ctx.subscriptions.push(
    ctx.commands.register('probe.self', () => 'ran'),
    ctx.commands.register('probe.echo', (...args) => args),
  );
  // A plugin running its own command while it activates must not wait on itself.
  probe.self = await ctx.commands.execute('probe.self');

  ctx.subscriptions.push(
    ctx.server.on('status', (data) => probe.events.push(data)),
    ctx.server.onDidChangeState((state) => probe.states.push(state)),
    ctx.document.onDidChange((doc) => probe.docs.push(doc)),
  );
  // Subscribing long after the retained event arrived still hears it.
  setTimeout(() => ctx.subscriptions.push(ctx.server.on('status', (data) => probe.late.push(data))), 800);

  ctx.subscriptions.push(
    ctx.views.registerProvider('probe.early', {
      resolveEarly: true,
      resolve(view) {
        probe.resolved.push(view.id);
        view.root.adoptedStyleSheets = [ctx.theme.baseSheet];
        const input = document.createElement('input');
        input.className = 'mdv-input';
        input.id = 'probe-input';
        const bump = document.createElement('button');
        bump.className = 'mdv-button';
        bump.textContent = 'Bump';
        bump.addEventListener('click', () => ctx.server.call('bump'));
        const state = document.createElement('span');
        state.id = 'probe-state';
        const sync = () => (state.textContent = ctx.server.state);
        sync();
        ctx.subscriptions.push(ctx.server.onDidChangeState(sync));
        view.root.append(input, bump, state);
        view.setBadge({ summary: 'ready', detail: '1s', level: 'attention' });
        ctx.subscriptions.push(view.onDidChangeVisibility((v) => probe.visibility.push(v)));
      },
    }),
    ctx.views.registerProvider('probe.lazy', {
      resolve(view) {
        probe.resolved.push(view.id);
        view.root.textContent = 'lazy content';
      },
    }),
    ctx.views.registerProvider('probe.broken', {
      resolve() {
        throw new Error('cannot draw');
      },
    }),
  );
  window.__probeCtx = ctx;
}
