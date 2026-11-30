declare namespace MoewPlugin {
  interface Context {
    scene: 'lobby' | 'studio'
    canUsePen: boolean
  }

  interface Panel {
    text?: string
    actions?: { id: string; label: string; disabled?: boolean }[]
  }

  type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
  type Preference = { [key: string]: JsonValue }

  interface Api {
    context(): Context
    render(panel: Panel): void
    storage: {
      get(): Promise<Preference | null>
      set(value: Preference): Promise<void>
    }
    studio: {
      setPen(pen: { color?: string; brush?: string }): Promise<void>
    }
  }

  function register(hooks: {
    onStart?(api: Api): void | Promise<void>
    onContextChange?(context: Context, api: Api): void | Promise<void>
    onAction?(action: string, api: Api): void | Promise<void>
  }): void
}
