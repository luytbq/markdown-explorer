// The page half: a view in the dock showing the count, a button that greets,
// and a command other plugins can run.
export async function activate(ctx) {
  let count = 0;
  let render = () => {};

  ctx.subscriptions.push(
    ctx.commands.register('hello.greet', async (name) => (await ctx.server.call('greet', { name })).count),

    ctx.server.on('count', (data) => {
      count = data.count;
      render();
    }),

    ctx.views.registerProvider('hello.main', {
      resolveEarly: true,
      resolve(view) {
        view.root.adoptedStyleSheets = [ctx.theme.baseSheet];
        const row = document.createElement('div');
        row.className = 'mdv-row';
        const label = document.createElement('span');
        const button = document.createElement('button');
        button.className = 'mdv-button mdv-button--primary';
        button.textContent = 'Greet';
        button.addEventListener('click', () => ctx.commands.execute('hello.greet', 'page'));
        const input = document.createElement('input');
        input.className = 'mdv-input';
        input.placeholder = 'type here';
        row.append(label, button, input);
        view.root.append(row);
        render = () => {
          label.textContent = `Greeted ${count} time(s)`;
          view.setBadge({ summary: `${count}`, level: count > 0 ? 'ok' : null });
        };
        render();
      },
    }),
  );
}
