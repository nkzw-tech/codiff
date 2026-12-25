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
      action={(value) => onChange(value === 'oldest')}
      align="end"
      items={[
        { label: 'Newest', value: 'newest' },
        { label: 'Oldest', value: 'oldest' },
      ]}
      label="Sort by date"
      value={ascending ? 'oldest' : 'newest'}
    />
  );
}
