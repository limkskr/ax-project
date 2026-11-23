import { useLayoutEffect, useRef } from 'react';
import type { RoomInputProps } from './RoomInput';
import { colors, fonts } from '../theme';

export function RoomInput({ value, scripted, disabled, placeholder, onChange, onSend }: RoomInputProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(132, Math.max(46, el.scrollHeight)) + 'px';
  }, [value]);
  useLayoutEffect(() => {
    if (!disabled) ref.current?.focus();
  }, [disabled]);
  return (
    <textarea
      ref={ref}
      aria-label={scripted ? '준비된 질문' : '질문 입력'}
      rows={1}
      value={value}
      disabled={disabled}
      readOnly={scripted}
      maxLength={2000}
      placeholder={placeholder}
      onChange={(event) => {
        if (!scripted) onChange(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        if (
          event.key !== 'Enter' ||
          event.shiftKey ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229
        )
          return;
        event.preventDefault();
        if (!event.repeat) onSend();
      }}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 46,
        maxHeight: 132,
        boxSizing: 'border-box',
        padding: '10px 2px',
        outline: 0,
        resize: 'none',
        fontFamily: fonts.regular + ', sans-serif',
        fontSize: 15,
        lineHeight: '24px',
        color: colors.ink,
        background: 'transparent',
        border: 0,
      }}
    />
  );
}
