import { TextInput, StyleSheet } from 'react-native';
import { colors, fonts } from '../theme';

export type RoomInputProps = {
  value: string;
  scripted: boolean;
  disabled: boolean;
  placeholder: string;
  onChange(value: string): void;
  onSend(): void;
};
export function RoomInput({ value, scripted, disabled, placeholder, onChange, onSend }: RoomInputProps) {
  return (
    <TextInput
      accessibilityLabel={scripted ? '준비된 질문' : '질문 입력'}
      editable={!disabled}
      value={value}
      onChangeText={scripted ? undefined : onChange}
      onSubmitEditing={onSend}
      multiline
      submitBehavior="submit"
      returnKeyType="send"
      maxLength={scripted ? value.length : 2000}
      autoCorrect={!scripted}
      contextMenuHidden={scripted}
      placeholder={placeholder}
      placeholderTextColor="#7C899C"
      style={s.input}
    />
  );
}
const s = StyleSheet.create({
  input: {
    flex: 1,
    minHeight: 46,
    maxHeight: 132,
    paddingHorizontal: 2,
    paddingVertical: 9,
    fontFamily: fonts.regular,
    fontSize: 15,
    lineHeight: 23,
    color: colors.ink,
  },
});
