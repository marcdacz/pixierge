import { useCallback, useState } from "react";
export function useMediaSelection(total: number, initial: string[] = []) {
  const [mode, setMode] = useState(initial.length > 0);
  const [state, setState] = useState({ all: false, ids: new Set(initial) });
  const isSelected = useCallback(
    (id: string) => (state.all ? !state.ids.has(id) : state.ids.has(id)),
    [state],
  );
  const toggle = useCallback(
    (id: string) =>
      setState((old) => {
        const ids = new Set(old.ids);
        if (ids.has(id)) ids.delete(id);
        else ids.add(id);
        return { ...old, ids };
      }),
    [],
  );
  const begin = useCallback((id?: string) => {
    setMode(true);
    setState({ all: false, ids: new Set(id ? [id] : []) });
  }, []);
  const cancel = useCallback(() => {
    setMode(false);
    setState({ all: false, ids: new Set() });
  }, []);
  const selectAll = useCallback(() => {
    setState({ all: true, ids: new Set() });
  }, []);
  const invert = useCallback(
    () => setState((old) => ({ ...old, all: !old.all })),
    [],
  );
  const clear = useCallback(() => setState({ all: false, ids: new Set() }), []);
  return {
    clear,
    mode,
    isSelected,
    toggle,
    begin,
    cancel,
    selectAll,
    invert,
    count: state.all ? total - state.ids.size : state.ids.size,
  };
}
