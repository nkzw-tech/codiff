import icon from './assets/icon.webp';

export default function CodiffLogo({ size }: { size: number }) {
  return (
    <picture className="codiff-web-logo">
      <source media="(prefers-color-scheme: dark)" srcSet="/icon-dark.svg" />
      <img alt="" draggable={false} height={size} src={icon} width={size} />
    </picture>
  );
}
