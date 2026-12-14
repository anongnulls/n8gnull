const SCROLL_IDLE_HIDE_MS = 750;
const SCROLLING_ATTRIBUTE = "data-gnull-scrolling";

export function markElementScrolling(
  timers: WeakMap<Element, ReturnType<typeof setTimeout>>,
  element: Element,
): void {
  const existing = timers.get(element);
  if (existing !== undefined) {
    clearTimeout(existing);
  } else {
    element.setAttribute(SCROLLING_ATTRIBUTE, "true");
  }
  timers.set(
    element,
    setTimeout(() => {
      timers.delete(element);
      element.removeAttribute(SCROLLING_ATTRIBUTE);
    }, SCROLL_IDLE_HIDE_MS),
  );
}

export function trackScrollActivity(): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  const onScroll = (event: Event) => {
    const target = event.target;
    const element =
      target instanceof Element ? target : target === document ? document.scrollingElement : null;
    if (!element) return;
    markElementScrolling(timers, element);
  };
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    document.removeEventListener("scroll", onScroll, { capture: true });
  };
}
