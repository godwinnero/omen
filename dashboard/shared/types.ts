export type PlanStatus = "clean" | "changes" | "error";
export type ConfigFormat = "nero" | "yaml" | "kustomize" | "helm";

export interface AppSummary {
  context: string;
  name: string;
  source: string;
  sourceFormat?: ConfigFormat;
  configEditable?: boolean;
  environment?: string;
  resourceCount: number;
  status: PlanStatus;
}

export interface PlanResult {
  output: string;
  exitCode: number | null;
  status: PlanStatus;
}

export interface AppDetail extends AppSummary {
  resources: string[];
  plan: PlanResult;
}

export interface HistoryVersion {
  version: number;
  modifiedAt: string;
}

export interface HistoryFile extends HistoryVersion {
  yaml: string;
}
