import { KpiStage } from "@/lib/types";

export const AMOCRM_ACCOUNT_BASE_URL = "https://dveriopt24.amocrm.ru";
export const MAIN_PIPELINE_ID = 4908391;
// Prospective change. An edit today must not reassign an older transition.
export const KPI_LAST_ENTRY_FROM = Date.parse("2026-12-13T15:35:00+03:00") / 1000;

export const AMO_STATUS = {
  NEW: 44423707,
  WORK: 44423710,
  NEED_IDENTIFIED: 44423713,
  MEASURE: 44423716,
  AWAITING_ARRIVAL: 62159506,
  MEASURE_COMPLETED: 44616250,
  INSTALL: 44616253,
  AWAITING_COMMISSION: 44616259,
  SALARY_RECONCILED: 44616256,
  COMMISSION_RECEIVED: 142,
  REFUSED: 143
} as const;

export const AMO_STATUS_SORT = {
  [AMO_STATUS.NEW]: 10,
  [AMO_STATUS.WORK]: 20,
  [AMO_STATUS.NEED_IDENTIFIED]: 30,
  [AMO_STATUS.MEASURE]: 40,
  [AMO_STATUS.AWAITING_ARRIVAL]: 50,
  [AMO_STATUS.MEASURE_COMPLETED]: 60,
  [AMO_STATUS.INSTALL]: 70,
  [AMO_STATUS.AWAITING_COMMISSION]: 80,
  [AMO_STATUS.SALARY_RECONCILED]: 90,
  [AMO_STATUS.COMMISSION_RECEIVED]: 10000,
  [AMO_STATUS.REFUSED]: 11000
} as const;

export const TYPE_OBJECT_FIELD_ID = 1020845;

export const TYPE_OBJECT_ENUMS = {
  "Межкомнатная": 554403,
  "Входная": 554405,
  "Откосы": 685515,
  "Входная нестандарт": 741585,
  "Козырьки": 743144
} as const;

export const EXCLUDED_RESPONSIBLE_USER_ID = 8445565;
// Historical stage attribution also needs former KPI managers.
export const AMO_KPI_MANAGER_NAME_BY_USER_ID: Record<number, string> = {
  7268314: "Филипп",
  10985322: "Татьяна",
  12043998: "Людмила"
};
export const ALLOWED_RESPONSIBLE_USER_NAMES = new Set(["Филипп", "Татьяна"]);

export const KPI_FIELD_IDS = {
  work: {
    date: 1164525,
    manager: 1164527,
    money: 1164529
  },
  measure: {
    date: 1164531,
    manager: 1164533,
    money: 1164535
  },
  install: {
    date: 1164537,
    manager: 1164539,
    money: 1164541
  }
} as const;

type KpiStageRule = { fixedAmount: number } | { budgetRate: number };

export const OBJECT_TYPE_RULES: Record<string, Partial<Record<KpiStage, KpiStageRule>>> = {
  "Входная": {
    measure: { budgetRate: 0.08 },
    install: { budgetRate: 0.08 }
  },
  "Межкомнатная": {
    work: { fixedAmount: 100 }
  },
  "Откосы": {
    work: { fixedAmount: 200 }
  },
  "Козырьки": {
    work: { fixedAmount: 300 }
  },
  "Входная нестандарт": {
    work: { fixedAmount: 500 }
  }
};

export const KPI_STAGE_META: Record<
  KpiStage,
  {
    label: string;
    reachedStatusId: number;
    reachedSort: number;
    fieldIds: (typeof KPI_FIELD_IDS)[KpiStage];
  }
> = {
  work: {
    label: "В работу",
    reachedStatusId: AMO_STATUS.WORK,
    reachedSort: 20,
    fieldIds: KPI_FIELD_IDS.work
  },
  measure: {
    label: "Замер",
    reachedStatusId: AMO_STATUS.MEASURE,
    reachedSort: 40,
    fieldIds: KPI_FIELD_IDS.measure
  },
  install: {
    label: "Монтаж",
    reachedStatusId: AMO_STATUS.INSTALL,
    reachedSort: 70,
    fieldIds: KPI_FIELD_IDS.install
  }
};

export const KPI_STAGE_ORDER: KpiStage[] = ["work", "measure", "install"];
export const SALARY_TRIGGER_STATUS_IDS = new Set<number>([
  AMO_STATUS.SALARY_RECONCILED,
  AMO_STATUS.COMMISSION_RECEIVED
]);
export const MANAGER_PAYMENT_STATUS_IDS = new Set<number>([
  AMO_STATUS.INSTALL,
  AMO_STATUS.AWAITING_COMMISSION,
  AMO_STATUS.SALARY_RECONCILED,
  AMO_STATUS.COMMISSION_RECEIVED
]);
export const AMO_KPI_SUPPORTED_STATUS_IDS = new Set<number>(Object.values(AMO_STATUS));
export function getStatusSort(statusId: number | null | undefined): number {
  if (!statusId) {
    return 0;
  }

  return AMO_STATUS_SORT[statusId as keyof typeof AMO_STATUS_SORT] ?? 0;
}
