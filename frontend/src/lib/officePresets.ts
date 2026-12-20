import { OfficeConnType } from "./officeApi";

export interface RoleTemplate {
  key: string;
  role: string;
  desc: string;
  defaultConn: OfficeConnType;
}

export interface ExternalPreset {
  key: string;
  name: string;
  connType: OfficeConnType;
  defaultEndpoint: string;
  desc: string;
}

export const ROLE_TEMPLATES: RoleTemplate[] = [
  { key: "director", role: "총괄 디렉터", desc: "전체 목표 조율·분업·최종 검수", defaultConn: "MCP" },
  { key: "research", role: "리서치", desc: "시장 조사·경쟁사 분석·근거 수집", defaultConn: "MCP" },
  { key: "strategy", role: "전략 기획", desc: "PRD·로드맵·의사결정 구조화", defaultConn: "A2A" },
  { key: "copywriter", role: "카피라이터", desc: "브랜드 카피·랜딩 문구·콘텐츠 초안", defaultConn: "A2A" },
  { key: "uxui", role: "UX/UI 기획", desc: "화면 흐름·IA·와이어프레임 명세", defaultConn: "A2A" },
  { key: "frontend", role: "프론트엔드 개발", desc: "React/TS UI 구현 및 상태 관리", defaultConn: "MCP" },
  { key: "backend", role: "백엔드 개발", desc: "API 설계·DB 스키마·비즈니스 로직", defaultConn: "MCP" },
  { key: "qa", role: "QA/테스트", desc: "테스트 시나리오·회귀 검증·버그 리포트", defaultConn: "브릿지" },
  { key: "data", role: "데이터 분석", desc: "지표 정의·SQL/파이썬 분석·시각화", defaultConn: "MCP" },
  { key: "marketing", role: "마케팅", desc: "캠페인 기획·채널 전략·성과 분석", defaultConn: "커넥터" },
  { key: "sales", role: "영업/CRM", desc: "리드 관리·제안서·고객 응대 초안", defaultConn: "커넥터" },
  { key: "legal", role: "법무/컴플라이언스", desc: "약관·개인정보·리스크 사전 검토", defaultConn: "A2A" },
  { key: "ops", role: "운영/자동화", desc: "배포·모니터링·정기 배치 워크플로우", defaultConn: "브릿지" },
];

export const EXTERNAL_PRESETS: ExternalPreset[] = [
  { key: "pickle", name: "피클", connType: "DB브릿지", defaultEndpoint: "db-bridge://pickle", desc: "전화·예약·일정 조율 (queue-db @pickle)" },
  { key: "muse", name: "뮤즈", connType: "DB브릿지", defaultEndpoint: "db-bridge://muse", desc: "Zapier·외부 앱 커넥터·백그라운드 VM (queue-db @muse)" },
  { key: "bird", name: "버드", connType: "DB브릿지", defaultEndpoint: "db-bridge://bird", desc: "네이버 쇼핑·예약·지도·캘린더·메일 (queue-db @bird)" },
  { key: "adot_all", name: "에이닷올", connType: "DB브릿지", defaultEndpoint: "db-bridge://adot_all", desc: "전화 대신 걸기·공공 증명서·KTX (queue-db @adot_all)" },
  { key: "eum_cube", name: "이음큐브", connType: "DB브릿지", defaultEndpoint: "db-bridge://eum_cube", desc: "혜택알리미·생활정보 조회 (queue-db @eum_cube)" },
  { key: "instinct", name: "인스팅트", connType: "DB브릿지", defaultEndpoint: "db-bridge://instinct", desc: "문자·전화 선제 대행 (queue-db @instinct)" },
  { key: "manus", name: "마누스", connType: "DB브릿지", defaultEndpoint: "db-bridge://manus", desc: "클라우드 자율 실행·예약/트리거 (queue-db @manus)" },
  { key: "email_bridge", name: "이메일 브릿지", connType: "이메일브릿지", defaultEndpoint: "mailto:", desc: "이메일 수신(작업명/워크대상) → 임시보관함 초안 저장 → 답변 자동 수집" },
  { key: "gemini", name: "Gemini", connType: "MCP", defaultEndpoint: "peer://auto", desc: "내부 agy-1/2/3 Direct Peer 자동 라우팅" },
  { key: "custom", name: "커스텀 A2A/MCP", connType: "A2A", defaultEndpoint: "peer://agy-1", desc: "직접 지정하는 내부 Peer 또는 외부 A2A/MCP URL" },
];

export const CONN_TYPES: OfficeConnType[] = ["DB브릿지", "이메일브릿지", "MCP", "A2A"];

export const PEER_QUICK_ENDPOINTS = [
  { label: "자동 선택 (최고 쿼터)", value: "peer://auto" },
  { label: "내부 agy-1", value: "peer://agy-1" },
  { label: "내부 agy-2", value: "peer://agy-2" },
  { label: "내부 agy-3", value: "peer://agy-3" },
];
