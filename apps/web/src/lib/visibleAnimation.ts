interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let windowFocused = typeof document !== "undefined" ? document.hasFocus() : true;

function syncWindowFocusAttribute() {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.windowFocused =
      windowFocused && document.visibilityState === "visible" ? "true" : "false";
  }
}

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting &&
    windowFocused &&
    document.visibilityState === "visible" &&
    !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  syncWindowFocusAttribute();
  for (const animation of animations.values()) updateAnimation(animation);
}

function handleWindowFocus() {
  windowFocused = true;
  updateAnimations();
}

function handleWindowBlur() {
  windowFocused = false;
  updateAnimations();
}

/**
 * Gates animations on both document visibilityState and window focus/blur
 * so unfocused windows stop idle animation frames.
 */
export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    windowFocused = document.hasFocus();
    syncWindowFocusAttribute();
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    document.addEventListener("visibilitychange", updateAnimations);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleWindowBlur);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const animation = { element, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAnimations);
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("blur", handleWindowBlur);
    }
  };
}
