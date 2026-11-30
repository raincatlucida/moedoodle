const colors = {
  plum: { label: '梅子紫 · 钢笔', color: '#804975', brush: 'fountain' },
  lake: { label: '湖水蓝 · 圆笔', color: '#387a9c', brush: 'round' },
  pine: { label: '松针绿 · 铅笔', color: '#48765c', brush: 'pencil' },
}

let selected

function render(api, context) {
  api.render({
    text: context.canUsePen
      ? selected ? `上次选择：${colors[selected].label}` : '选择一套配色与笔刷。'
      : '进入可作画的画室后使用色板。',
    actions: Object.entries(colors).map(([id, preset]) => ({ id, label: preset.label, disabled: !context.canUsePen })),
  })
}

MoewPlugin.register({
  async onStart(api) {
    const saved = await api.storage.get()
    if (saved && Object.hasOwn(colors, saved.selected)) selected = saved.selected
    render(api, api.context())
  },
  onContextChange(context, api) { render(api, context) },
  async onAction(id, api) {
    if (!Object.hasOwn(colors, id)) return
    const { color, brush } = colors[id]
    await api.studio.setPen({ color, brush })
    await api.storage.set({ selected: id })
    selected = id
    render(api, api.context())
  },
})
