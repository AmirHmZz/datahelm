import { siClickhouse, siMongodb, siPostgresql } from "simple-icons";
export const engines = {
  mongodb: {
    name: "MongoDB",
    type: "Document",
    icon: siMongodb,
    color: "#16a566",
  },
  clickhouse: {
    name: "ClickHouse",
    type: "Analytical",
    icon: siClickhouse,
    color: "#d2a91e",
  },
  postgresql: {
    name: "PostgreSQL",
    type: "Relational",
    icon: siPostgresql,
    color: "#478dcc",
  },
} as const;
export type Engine = keyof typeof engines;
export function EngineMark({
  engine = "mongodb",
  size = 18,
}: {
  engine?: Engine;
  size?: number;
}) {
  const { icon, color, name } = engines[engine];
  return (
    <svg
      width={size}
      height={size}
      aria-hidden="true"
      data-engine={name}
      viewBox="0 0 24 24"
      fill={color}
    >
      <path d={icon.path} />
    </svg>
  );
}
