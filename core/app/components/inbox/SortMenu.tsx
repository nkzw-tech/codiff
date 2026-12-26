import { ChoiceMenu } from '../ChoiceMenu.tsx';

export function SortMenu({
  ascending,
  onChange,
}: {
  ascending: boolean;
  onChange: (ascending: boolean) => void;
}) {
  return (
    <ChoiceMenu
      align="end"
      items={[
        { label: 'Newest', value: 'newest' },
        { label: 'Oldest', value: 'oldest' },
      ]}
      label="Sort by date"
      onChange={(value) => onChange(value === 'oldest')}
      value={ascending ? 'oldest' : 'newest'}
    />
  );
}
