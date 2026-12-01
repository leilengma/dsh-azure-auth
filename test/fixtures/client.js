window.__ModuleLoader__.load({
  id: '__PACKAGE__',
  factory(require) {
    const { createElement } = require('react')
    const id = '__ENTRY__'
    const label = '__PANEL__'
    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id, label: () => label }, () => null,
        ))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, () =>
          createElement('section', null,
            createElement('h1', null, label),
            id === 'azure-auth' ? null : createElement('button', {
              onClick: () => ctx.layout.selectPanel('azure-auth'),
            }, 'Open Azure Account'),
          ),
        ))
      },
    }
  },
})
