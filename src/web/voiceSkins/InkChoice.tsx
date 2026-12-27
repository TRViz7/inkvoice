import { MenuButton } from '../components/MenuButton.js';

export function InkChoice({ label, value, options, change, fallback }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  change: (value: string) => void;
  fallback?: string;
}) {
  return <div className="ink-pref-choice">
    <span>{label}</span>
    <MenuButton label={options.find(option => option.value === value)?.label ?? fallback ?? value}
      menuLabel={label} options={options} selectedValue={value} onSelect={change} />
  </div>;
}
