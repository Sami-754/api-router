import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  group?: string;
  disabled?: boolean;
}

interface MenuPosition {
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
  placement: "bottom" | "top";
}

function computeMenuPosition(trigger: HTMLElement): MenuPosition {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 5;
  const margin = 8;

  const spaceBelow = vh - rect.bottom - gap - margin;
  const spaceAbove = rect.top - gap - margin;
  const placeAbove = spaceBelow < 200 && spaceAbove > spaceBelow;
  const availableY = placeAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(120, Math.min(300, availableY));

  const maxWidth = Math.min(380, vw - margin * 2);
  const minWidth = Math.min(Math.max(rect.width, 168), maxWidth);
  const left = Math.max(margin, Math.min(rect.left, vw - minWidth - margin));

  return {
    left,
    minWidth,
    maxWidth,
    maxHeight,
    placement: placeAbove ? "top" : "bottom",
    ...(placeAbove
      ? { bottom: vh - rect.top + gap }
      : { top: rect.bottom + gap }),
  };
}

function getPortalTarget(trigger: HTMLElement | null): HTMLElement {
  return (trigger?.closest("dialog") as HTMLElement | null) ?? document.body;
}

export function Select({
  value,
  onChange,
  options,
  placeholder = "Select…",
  disabled = false,
  required = false,
  searchable,
  searchPlaceholder = "Filter…",
  ariaLabel,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pos, setPos] = useState<MenuPosition | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const showSearch = searchable ?? options.length >= 9;

  const selected = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.hint && opt.hint.toLowerCase().includes(q)) ||
        (opt.group && opt.group.toLowerCase().includes(q)),
    );
  }, [options, query]);

  const updatePosition = useCallback(() => {
    if (!triggerRef.current) return;
    setPos(computeMenuPosition(triggerRef.current));
  }, []);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery("");
    setActiveIndex(-1);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    updatePosition();
    const currentIdx = options.findIndex(
      (opt) => opt.value === value && !opt.disabled,
    );
    setActiveIndex(
      currentIdx >= 0 ? currentIdx : options.findIndex((opt) => !opt.disabled),
    );
    setOpen(true);
  }, [disabled, options, updatePosition, value]);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const onResizeOrScroll = () => updatePosition();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      close(false);
    };
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, updatePosition, close]);

  useEffect(() => {
    if (!open) return;
    if (showSearch) {
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open, showSearch]);

  useEffect(() => {
    if (!open) return;
    if (activeIndex < 0 || activeIndex >= filtered.length) {
      const firstEnabled = filtered.findIndex((opt) => !opt.disabled);
      setActiveIndex(firstEnabled);
    }
  }, [open, filtered, activeIndex]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const moveActive = (delta: number) => {
    if (!filtered.length) return;
    let next = activeIndex;
    for (let step = 0; step < filtered.length; step++) {
      next = (next + delta + filtered.length) % filtered.length;
      if (!filtered[next]?.disabled) {
        setActiveIndex(next);
        return;
      }
    }
  };

  const commit = (opt: SelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    close(true);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!open) {
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Enter" ||
        event.key === " "
      ) {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close(false);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      const first = filtered.findIndex((opt) => !opt.disabled);
      if (first >= 0) setActiveIndex(first);
    } else if (event.key === "End") {
      event.preventDefault();
      for (let i = filtered.length - 1; i >= 0; i--) {
        if (!filtered[i]?.disabled) {
          setActiveIndex(i);
          break;
        }
      }
    } else if (event.key === "Enter") {
      if (activeIndex >= 0 && filtered[activeIndex]) {
        event.preventDefault();
        commit(filtered[activeIndex]);
      }
    } else if (event.key === " " && !showSearch) {
      if (activeIndex >= 0 && filtered[activeIndex]) {
        event.preventDefault();
        commit(filtered[activeIndex]);
      }
    }
  };

  const displayLabel = selected ? selected.label : placeholder;
  const isMutedDisplay =
    !selected || (selected.value === "" && !selected.label);

  const menuStyle: CSSProperties = pos
    ? {
        position: "fixed",
        left: pos.left,
        minWidth: pos.minWidth,
        maxWidth: pos.maxWidth,
        top: pos.top,
        bottom: pos.bottom,
      }
    : { position: "fixed", visibility: "hidden" };

  let lastGroup: string | undefined;

  return (
    <div
      className={`select-root${open ? " select-root--open" : ""}${className ? ` ${className}` : ""}`}
    >
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        className={`select-trigger${open ? " select-trigger--open" : ""}${isMutedDisplay ? " select-trigger--placeholder" : ""}`}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className="select-trigger__text">{displayLabel}</span>
        {selected?.hint && (
          <span className="select-trigger__hint">{selected.hint}</span>
        )}
        <Icon
          name="chevron-down"
          size={14}
          className="select-trigger__chevron"
        />
      </button>

      {required && (
        <input
          className="select-required-proxy"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={value}
          onChange={() => {}}
        />
      )}

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={`select-menu select-menu--${pos?.placement ?? "bottom"}`}
            style={menuStyle}
            onKeyDown={handleKeyDown}
          >
            {showSearch && (
              <div className="select-search">
                <Icon name="search" size={13} className="select-search__icon" />
                <input
                  ref={searchRef}
                  type="text"
                  className="select-search__input"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                  placeholder={searchPlaceholder}
                  aria-label="Filter options"
                />
                {query && (
                  <button
                    type="button"
                    className="select-search__clear"
                    aria-label="Clear filter"
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
            )}

            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              className="select-list"
              style={{
                maxHeight: pos
                  ? Math.max(96, pos.maxHeight - (showSearch ? 42 : 8))
                  : 240,
              }}
            >
              {filtered.length === 0 ? (
                <div className="select-empty">No matching options</div>
              ) : (
                filtered.map((opt, index) => {
                  const showGroupHeader = opt.group && opt.group !== lastGroup;
                  if (opt.group) lastGroup = opt.group;
                  const isSelected = opt.value === value;
                  const isActive = index === activeIndex;

                  return (
                    <div key={`${opt.group ?? ""}:${opt.value}:${index}`}>
                      {showGroupHeader && (
                        <div className="select-group">{opt.group}</div>
                      )}
                      <button
                        type="button"
                        role="option"
                        data-option-index={index}
                        aria-selected={isSelected}
                        disabled={opt.disabled}
                        className={`select-option${isSelected ? " select-option--selected" : ""}${isActive ? " select-option--active" : ""}`}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => commit(opt)}
                      >
                        <span className="select-option__body">
                          <span className="select-option__label">
                            {opt.label}
                          </span>
                          {opt.hint && (
                            <span className="select-option__hint">
                              {opt.hint}
                            </span>
                          )}
                        </span>
                        {isSelected && (
                          <Icon
                            name="check"
                            size={13}
                            className="select-option__check"
                          />
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          getPortalTarget(triggerRef.current),
        )}
    </div>
  );
}

export function Combobox({
  value,
  onChange,
  options,
  placeholder,
  disabled = false,
  required = false,
  ariaLabel,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pos, setPos] = useState<MenuPosition | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return options.slice(0, 80);
    const exactMatch = options.some((opt) => opt.value.toLowerCase() === q);
    if (exactMatch) return options.slice(0, 80);
    return options
      .filter(
        (opt) =>
          opt.label.toLowerCase().includes(q) ||
          opt.value.toLowerCase().includes(q) ||
          (opt.hint && opt.hint.toLowerCase().includes(q)),
      )
      .slice(0, 80);
  }, [options, value]);

  const updatePosition = useCallback(() => {
    if (!rootRef.current) return;
    setPos(computeMenuPosition(rootRef.current));
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const onResizeOrScroll = () => updatePosition();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      close();
    };
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, updatePosition, close]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const commit = (opt: SelectOption) => {
    onChange(opt.value);
    close();
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        updatePosition();
        setOpen(true);
        setActiveIndex(0);
      } else if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length);
      }
    } else if (event.key === "ArrowUp") {
      if (!open) return;
      event.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex(
          (prev) => (prev - 1 + filtered.length) % filtered.length,
        );
      }
    } else if (event.key === "Enter") {
      if (open && activeIndex >= 0 && filtered[activeIndex]) {
        event.preventDefault();
        commit(filtered[activeIndex]);
      }
    } else if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    } else if (event.key === "Tab") {
      close();
    }
  };

  const menuStyle: CSSProperties = pos
    ? {
        position: "fixed",
        left: pos.left,
        minWidth: pos.minWidth,
        maxWidth: pos.maxWidth,
        top: pos.top,
        bottom: pos.bottom,
      }
    : { position: "fixed", visibility: "hidden" };

  return (
    <div
      ref={rootRef}
      className={`combobox${open ? " combobox--open" : ""}${className ? ` ${className}` : ""}`}
    >
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        required={required}
        className="combobox__input"
        value={value}
        placeholder={placeholder}
        onFocus={() => {
          if (options.length > 0) {
            updatePosition();
            setOpen(true);
          }
        }}
        onChange={(event) => {
          onChange(event.target.value);
          if (!open && options.length > 0) {
            updatePosition();
            setOpen(true);
          }
          setActiveIndex(-1);
        }}
        onKeyDown={handleKeyDown}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Toggle suggestions"
        disabled={disabled}
        className="combobox__toggle"
        onClick={() => {
          if (open) {
            close();
          } else {
            updatePosition();
            setOpen(true);
            inputRef.current?.focus();
          }
        }}
      >
        <Icon
          name="chevron-down"
          size={14}
          className="select-trigger__chevron"
        />
      </button>

      {open &&
        options.length > 0 &&
        createPortal(
          <div
            ref={menuRef}
            className={`select-menu select-menu--${pos?.placement ?? "bottom"}`}
            style={menuStyle}
          >
            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              className="select-list"
              style={{ maxHeight: pos ? Math.max(96, pos.maxHeight - 8) : 240 }}
            >
              {filtered.length === 0 ? (
                <div className="select-empty">
                  No matching suggestions — using custom value
                </div>
              ) : (
                filtered.map((opt, index) => {
                  const isSelected = opt.value === value;
                  const isActive = index === activeIndex;
                  return (
                    <button
                      key={`${opt.value}:${index}`}
                      type="button"
                      role="option"
                      data-option-index={index}
                      aria-selected={isSelected}
                      className={`select-option${isSelected ? " select-option--selected" : ""}${isActive ? " select-option--active" : ""}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => commit(opt)}
                    >
                      <span className="select-option__body">
                        <span className="select-option__label">
                          {opt.label}
                        </span>
                        {opt.hint && (
                          <span className="select-option__hint">
                            {opt.hint}
                          </span>
                        )}
                      </span>
                      {isSelected && (
                        <Icon
                          name="check"
                          size={13}
                          className="select-option__check"
                        />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          getPortalTarget(rootRef.current),
        )}
    </div>
  );
}
