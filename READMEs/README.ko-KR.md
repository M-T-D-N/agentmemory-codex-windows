# Windows용 Codex AgentMemory

[English](../README.md) · [日本語](README.ja-JP.md) · [설치·갱신 절차](../INSTALL_FOR_AGENTS.md)

현재 공개된 최신 Windows 시험판은 **preview.19 / r269**이며 AgentMemory 0.9.30을 포함합니다. 설치하려면 같은 Release의 런처, ZIP, 설명 파일과 체크섬을 함께 사용하세요. [preview.19 다운로드](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.19) · [해당 버전 설치 안내](https://github.com/M-T-D-N/agentmemory-codex-windows/blob/v0.1.0-preview.19/packaging/windows-codex/npm/README.md)

**배포 후보는 preview.21 / r303**(`0.1.0-preview.21`)입니다. 기준은 업스트림 AgentMemory 0.9.34와 데이터 계약 버전 5입니다. 직접 갱신 대상은 AgentMemory 0.9.30 기반의 비공개 관리 설치 preview.20 / r293입니다. 공개 시 preview.21 Release에서 배포물의 소스 커밋, 해당 CI 실행과 다운로드 파일의 해시를 확인할 수 있습니다. [공개 후 preview.21 Release](https://github.com/M-T-D-N/agentmemory-codex-windows/releases/tag/v0.1.0-preview.21) · [업스트림 소스](https://github.com/rohitg00/agentmemory/tree/edc8b497cbe5ff33bb6d411af77f0ee90d243751) · [변경 이력](../CHANGELOG.md)

기존 설치의 상태 확인에서 HTTP 503과 `shutdown_failed`가 표시되면 현재 저장소와 종료 로그를 보존한 뒤 복구 절차를 확인하세요. [Windows 복구 안내](../packaging/windows-codex/README.md#recovering-a-session-with-a-pending-metadata-update)

수집기는 지원하는 Codex Desktop 분기 대화에서 앱이 만든 안내문을 확인한 뒤 실제 사용자 메시지를 읽습니다. 이전 턴의 도구 진행 표시가 중복임을 입증하면 다음 턴에서 수집을 이어갑니다. 원문이 불명확하면 기존 커서를 보존합니다. 로컬 Qwen의 그래프 응답을 해석할 수 없을 때는 그 사유를 별도로 기록합니다. [변경·검증 범위](../CHANGELOG.md)

## 설치 형태 선택

공개판을 설치하려면 위의 고정 설치 안내를 따르세요. 아래는 0.9.34 설치 소스에서 확인할 수 있는 진입점입니다.

| 현재 상태 | 대상과 처리 방식 |
|---|---|
| 새 설치 | 빈 설치 경로와 프로젝트 레지스트리를 지정합니다. 기본 실행은 준비·활성화·서비스 확인까지 수행합니다. 단계를 나누려면 `-Fresh`로 준비한 다음 `-ActivatePrepared`로 활성화합니다. |
| 기존 Windows 관리 설치(r293 포함) | **기존 설치 경로**에서 일반 갱신을 먼저 미리 봅니다. 설치 신원, 직전 버전, 데이터 계약과 해시를 대조한 뒤 같은 설치가 소유한 데이터·인증·예약 작업을 유지하면서 런타임을 갱신하는 경로입니다. r293 → 0.9.34 운영 갱신은 최종 후보로 별도 확인해야 합니다. |
| 업스트림 원본 설치 | 0.9.29부터 후보 호환 버전(현재 0.9.34)까지의 정식 패키지와 원래 홈·런타임·파일 저장소를 **별도 빈 설치 경로**와 구분합니다. 원본 작성 프로세스가 종료됐는지 증명하고 구성과 `state_store.db` **디렉터리**를 확인한 뒤 복사합니다. 지원하는 로컬 native·Compose 형태만 해당하며 Redis·Docker·소유 불명 자료에는 별도 이관이 필요합니다. |
| standalone MCP나 npm 패키지만 있음 | 패키지나 `standalone.json` 한 개로 기존 전체 저장소를 식별할 수 없습니다. 원본을 보존하세요. worker에 연결되지 않은 standalone 세션에서는 완전한 이식용 백업을 만들 수 없습니다. |

기준 환경은 Windows 11 x64, Windows PowerShell 5.1, Node.js 24+입니다. 신규 설치 기본값에서 REST·stream·viewer·Windows MCP는 루프백 **3111–3114**, 엔진은 **49134**를 씁니다. 설치기가 실제 포트와 경로를 대조합니다. Daemon·Watchdog 예약 작업과 로컬 DPAPI 인증은 현재 사용자 소유입니다. 로컬 Qwen은 선택 기능으로 그래프 추출에 사용합니다. Codex Desktop과 Codex CLI는 같은 관리 훅과 루프백 MCP 등록을 사용합니다. [설치 옵션과 복구 범위](../INSTALL_FOR_AGENTS.md) · [운영 안내](../packaging/windows-codex/README.md)

## 수집·검색·그래프 변경점

일반 텍스트 채팅만 수집합니다. 정확한 Codex exec 실행과 realtime_voice 음성 채팅은 회상·수집을 건너뛰고 상태에 각각 별도 건수로 표시합니다. 기존 저장 기록은 보존하며 출처가 불명확한 입력은 계속 검토 대상으로 남습니다.

업스트림에는 상태를 유지하지 않는 `POST /agentmemory/mcp`가 추가됐고, 핵심 도구 9개에 `memory_lesson_recall`이 포함됐습니다. Windows 관리형 Codex 연결은 별도로 인증하는 루프백 `/mcp`를 사용합니다. 소스에는 MCP 도구 58개, 리소스 6개, 프롬프트 3개, 스킬 17개가 정의돼 있습니다. HTTP 메서드와 경로를 한 쌍으로 세면 REST 엔드포인트가 153개입니다. MCP용 HTTP 경로 9개는 [API 참조](../plugin/skills/agentmemory-rest-api/REFERENCE.md)에 별도로 나옵니다. 관리형 훅 4개가 세션·사용자 입력·최종 응답을 원문 관측에 연결합니다. 프로젝트와 에이전트 범위를 지키며, 키워드·저장 그래프·선택적 벡터 검색은 각각 준비 상태가 다를 수 있습니다.

번들 훅과 Pi·OMP·DSH 커넥터는 로컬 대기열이 켜져 있으면 개인정보 필터를 거친 이벤트를 먼저 저장한 뒤 전송합니다. 응답을 받기 전에 종료돼도 다음 실행에서 같은 이벤트 ID로 다시 보낼 수 있습니다. 후속 훅이 없어도 실행 중인 워커가 대기 중인 입력을 다시 처리합니다. 관리형 파일 저장소에서 관측 저장을 확인하거나 해당 이벤트를 원문 수집기가 맡았다는 처리 기록을 확인하면 대기 사본을 정리합니다. 예전 기록에 당시 원문을 식별할 정보가 없으면 해당 입력은 대기열에 남아 용량을 사용합니다. 대기열 용량과 거부된 이벤트는 `/agentmemory-status`에서 확인할 수 있습니다.

0.9.34에서 새로 만드는 업스트림 그래프 검색 인덱스는 상태 범위 64개로 나뉩니다. 예전에 만든 단일 범위 인덱스는 명시적으로 이관하기 전까지 유지되며 구버전은 새 구조를 읽을 수 없습니다. 인덱스는 파생 자료입니다. 검색이나 그래프 표본 한 건만으로 전체 추출·백업의 완전성을 판단할 수 없습니다. 대규모 그래프 재색인은 운영 전환과 분리해 진행합니다. [인덱스 이관 안내](../docs/reliability/graph-index-migration.md)

## 검증·지원 범위

0.9.34의 새 설치·관리 갱신·정상 재시작·고정된 기동 전 실패 복구와 실제 native Codex·운영 Qwen 결과에는 최종 소스와 배포물의 영수증이 필요합니다. 엔진 기동을 시도했거나 데이터 계약이 바뀌면 자동 복구를 보류하고 데이터를 보존할 수 있습니다. 이전 실패와 미실행 항목은 해당 버전 기록에 남아 있습니다. [공개 r269 검증](../docs/PREVIEW_19.md) · [r288–r292 검증 및 실패 이력](../docs/PREVIEW_20.md)

소스 빌드는 iii 0.25.1, Windows용으로 패치한 State 0.22.22, HTTP 0.22.8 및 일치하는 네이티브 소스 자료가 필요합니다. 공개 preview.19 사용자는 해당 버전의 빌드 완료 패키지를 받으면 됩니다. 지원 요청에는 버전·실패 단계·종료 코드·민감값을 가린 오류만 기입하세요. Windows 어댑터는 Codex로 개발했으며 검증 범위는 각 기록에 표시합니다. [빌드 절차](../INSTALL_FOR_AGENTS.md#2-verify-the-source-checkout) · [지원](../SUPPORT.md) · [보안](../SECURITY.md) · [원저작자 고지](../NOTICE) · [라이선스](../LICENSE)

## 공개 preview.19의 참고 동작

아래는 0.9.30 계열 공개판의 검색 범위·확인된 지연·그래프 기동 조건을 남긴 기록입니다. 0.9.34 검증은 위의 구분을 따릅니다.

## 검색·필터·인덱스의 동작과 검증 범위

일반 검색은 저장된 원문·lesson과 그래프를 조회하며 Qwen에 답변 생성을 요청하지
않습니다. Qwen은 별도의 백그라운드 그래프 추출에만 사용합니다. 후보를 최종 건수로
제한하기 전에 정본의 프로젝트·발화자·보관 상태·주변 UI 출처를 확인하고, 코드·인용문
안의 원문은 보존합니다. `memory_smart_search` 후보의 `expandIds`로 출처를 확인합니다.

키워드 snapshot과 그래프 조회 shard는 재생성 가능한 인덱스입니다. 표현을 축소해도
정본 대화·원문·ID는 삭제하지 않습니다. preview.14는 여러 시작점이 같은 원문에
도달할 때 가장 높은 점수의 후보와 해당 문맥·출처를 함께 유지합니다. 먼저 발견한
약한 연결이 나중의 직접 일치를 가리던 문제를 수정했습니다.

기존 검사는 검색·필터·수집·그래프 출처·인증·설치·복구를 다룹니다. 이번 회귀 검사는
시작점의 양쪽 순서, 직접 일치, 더 짧은 확장, 출처 교체와 결과 제한을 확인합니다.
실제 설치본은 기대 원문 ID가 고정된 과거 질문 50건으로 확인하며 정확한 결과는
release 설명에 남깁니다. 단위 검사 통과와 실제 환경의 성공을 구분합니다.

preview.13에서 재현된 약 6초 지연은 MCP 완료까지 약 1.4초, 이후 호출 스크립트
재개까지 약 4.5초가 더 걸린 사례입니다. 완료 이후 구간의 정확한 원인과 다른 대화의
영향은 미확정이며 이번 순위 수정으로 그 지연이 해결됐다고 주장하지 않습니다.
AdGuard·리다이렉트 드라이버 호환성도 미검증입니다. 자세한 기능과 검증 한계는
[영문 설명](../README.md#how-search-filtering-and-indexes-work)을 참조하세요.

## 그래프 갱신 시점

1. 관리형 훅이 정상 대화를 observation으로 저장합니다. 새 observation의 저장이
   완료되면 기존 backlog scheduler를 깨웁니다. 거부·중복 입력은 깨우지 않으며,
   깨우기 실패도 이미 저장한 observation을 무효화하지 않습니다.
2. 현재 Codex 모델이 작업 중 결정한 사안과 검증된 해결책 중 재사용할 내용을
   공식 memory·lesson·graph 도구로 출처와 함께 선별 기록합니다. 최종 답변을
   수집했다는 사실만으로 그 내용을 검증된 결정으로 승격하지 않습니다.
3. 선택형 로컬 Qwen graph provider가 설정되어 있고 사용 가능하면 제한된 batch로
   그래프를 보강합니다. runtime 준비 상태가 15초간 안정적인지 확인하며, 이미
   안정적인 runtime은 observation 저장 때마다 다시 15초를 기다리지 않습니다.
   drain당 최대 4 batch를 처리하고 모두 처리하면 30초 간격으로 이어갑니다.
   신호 누락·재시작은 15분 복구 확인으로 처리하며 전경 Qwen 작업이 있으면 cursor를
   넘기지 않고 미룹니다.

Windows 어댑터는 Qwen이 꺼져 있고 기존 선택 기준상 처리할 observation이 있으면
작업공간의 LocalAI launcher에 조건부 기동을 자동 요청합니다. 수동 보류·메모리 여유·
공유 GPU 보호는 기존 launcher가 판정하며, 보류 후에는 15분 복구 주기로 재확인합니다.
이 worker가 직접 켠 인스턴스만 backlog가 빈 상태로 5분이 지나면 소유 토큰으로 종료합니다.
해당 LocalAI 설치가 없는 환경에서는 실행 중인 provider를 이용하는 기존 방식이 유지됩니다.
이 공개판에는 호스트 프로그램이나 모든 PC에 적용할 GPU/RAM 기준을 포함하지
않습니다. provider 없는 수동 curation과 구조적 graph 추출도 사용할 수 있습니다.
