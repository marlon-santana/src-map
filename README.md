# src-map

Extensão do VS Code que mapeia a árvore de componentes de **qualquer projeto React** (CRA, Vite, Next.js, React Router, React Native/Expo…): acha o componente que você vai mexer e o arquivo onde o erro estourou. Nasceu no `proz-frontend` e continua funcionando nele do mesmo jeito. O visual e os filtros seguem o `cc-activity-map`. Veja o `SPEC.md` para o desenho completo.

- **Grafo:** visão em colunas (rotas → card → dependências → donos) ligadas por linhas, com o caminho selecionado em verde. Navegue com ‹ › ou pelo botão "Ver no grafo" do card; clique numa rota ou dependência abre o arquivo.
- **Mapa:** um card por tela (a pasta — ou o arquivo, quando várias telas dividem a pasta — do componente de cada rota) e uma seção "Compartilhados". Clique abre a árvore de arquivos e as dependências; clique num arquivo abre no editor.
- **Rota atual:** com o Chrome conectado, o card da tela em que você está pulsa, os visitados deixam rastro e uma barra mostra as últimas 10 rotas.
- **Erros:** exceção, erro de render, promise rejeitada e HTTP 4xx/5xx deixam o card vermelho. Ao abrir o card, o arquivo da função que quebrou fica com borda vermelha (e o caminho de chamada em laranja). Clique abre na linha.

> **Escopo:** funciona em qualquer repositório com `package.json`. O mapa estático (cards, árvore, dependências) serve para qualquer projeto JS/TS; a parte em tempo real (componentes montados e cliques) precisa de React em modo dev com `_debugSource` (React 16–18 com o JSX dev transform; o React 19 removeu esse campo, então lá ficam só rota e erros). Veja [Como o projeto é detectado](#como-o-projeto-é-detectado).

## Como o projeto é detectado

Nada é fixo: o src-map lê a configuração do próprio repositório. Tudo pode ser sobrescrito em [Configuração](#configuração).

| O quê | Detecção automática |
| --- | --- |
| Projeto | `srcMap.projectRoot`, senão a primeira pasta do workspace com `package.json` (prefere a que depende de `react`/`next`/`react-native`). |
| Pasta do código | `src/` se existir, senão a raiz. |
| Aliases de import | `paths`/`baseUrl` do `tsconfig.json`/`jsconfig.json` (com `extends` e `references`), `alias`/`root` do babel `module-resolver`, `resolve.alias` do `vite.config`, `craco.config` e `webpack.config`. |
| Rotas | React Router (`<Route path element/component>`, rotas aninhadas com path relativo, `index`, objetos `{ path, element\|component\|Component\|lazy, children }`, `createBrowserRouter`, `lazy(() => import())`), React Navigation (`<Stack.Screen name component>`), helpers próprios em pastas/arquivos de rotas (ex.: `appRoute(ROUTE.X, Comp)`), Next.js (`pages/` e `app/`) e expo-router (`app/`). Paths podem vir de constantes importadas (`ROUTES.ADMIN.USERS`, `` `${BASE}/x` ``, spreads). |
| Cards | Uma pasta por componente de rota; várias telas soltas na mesma pasta (`pages/Home.tsx`, `pages/About.tsx`) viram um card por arquivo. Wrappers que envolvem todas as rotas (`<Private>`, layouts, providers) são descartados. Sem nenhuma rota, cada pasta de `features/`, `modules/`, `pages/`, `screens/` ou `views/` vira um card. |
| Faixas | Primeira pasta de páginas do caminho (`pages/Admin/Secretary/X` → "Admin · Secretary"; `features/users` → "features"). |
| Compartilhados | `atoms/molecules/organisms/templates` (Atomic Design); senão as pastas `components/`, `shared/`, `common/`, `ui/` mais altas fora de features. Pastas com `index` viram cards; sem nenhuma, cada arquivo vira um card. |
| Encanamento HTTP | Pastas `http/`, `apiClient/`, `axios/` e arquivos `httpClient`, `apiClient`, `axios*`, `fetcher`, `request`: nunca são apontados como culpados de erro HTTP. |
| URL do app | `PORT` do `.env*` (só essa linha é lida), `--port`/`PORT=` dos scripts, `server.port` do `vite.config`, depois o padrão do framework (Vite 5173, Expo 8081, Next/CRA 3000). A primeira que responder é usada. |
| Dev server (Iniciar) | Script `dev` ou `start` do `package.json`, com o gerenciador do lockfile (npm, yarn, pnpm, bun). |

## Instalação via Claude Code (recomendado)

Não precisa seguir os passos manuais: abra o Claude Code (no VS Code ou no terminal), em qualquer pasta, e cole o prompt abaixo.

````text
Instale a extensão VS Code "src-map" para mim, seguindo a seção
"Instruções para o agente (Claude Code)" do README do repositório
https://github.com/marlon-santana/src-map (leia o README no GitHub antes
de executar). No final, me diga o que foi instalado e o que eu preciso fazer manualmente.
````

Depois que o repositório estiver clonado, o mesmo fluxo fica disponível como a skill `/install-src-map` (em `.claude/skills/install-src-map/`), útil para atualizar a extensão numa versão nova.

O Claude Code vai pedir permissão para `git clone` e para `code --install-extension`. Aprove normalmente; **não** é necessário liberar nada além disso.

### Instruções para o agente (Claude Code)

> Esta seção é escrita para ser executada pelo Claude Code. Siga os passos em ordem, sem pular a verificação final. Todos os passos são idempotentes (podem ser repetidos sem efeito colateral).

**Regras:**

- Instalar apenas a extensão. **Não** iniciar o dev server do projeto do usuário, **não** abrir o Chrome, **não** ler arquivos `.env` nem código do projeto do usuário e **não** pedir tokens ou senhas.
- Não usar `--no-verify`, `sudo` nem alterar PATH/configurações do sistema. Se o comando `code` não for encontrado, seguir o passo 2 e, se ainda assim falhar, parar e orientar o usuário (passo 6).
- Não publicar nem enviar nada para fora da máquina.

**Passo 1 — Identificar o sistema e baixar o repositório**

Diretório sugerido: `~/claude-tools/src-map` (no Windows, `$HOME\claude-tools\src-map`). Se a pasta já existir, rodar `git pull` nela em vez de clonar de novo.

```bash
# macOS / Linux / Git Bash
mkdir -p ~/claude-tools && cd ~/claude-tools
[ -d src-map ] && git -C src-map pull --ff-only \
  || git clone https://github.com/marlon-santana/src-map.git
cd src-map
```

```powershell
# Windows (PowerShell)
New-Item -ItemType Directory -Force "$HOME\claude-tools" | Out-Null
Set-Location "$HOME\claude-tools"
if (Test-Path src-map) { git -C src-map pull --ff-only } else { git clone https://github.com/marlon-santana/src-map.git }
Set-Location src-map
```

**Passo 2 — Localizar o CLI do VS Code**

Testar nesta ordem e usar o primeiro que existir:

1. `code --version` (já no PATH). Atenção: se o PATH apontar para outro editor (por exemplo o Cursor), o `--install-extension` instalaria nele. Confira com `code --version`/`code --help` e, se não for o VS Code, use o caminho completo abaixo.
2. macOS: `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code`
3. Windows: `$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd`, depois `$env:ProgramFiles\Microsoft VS Code\bin\code.cmd`
4. Linux: `/usr/bin/code` ou `/snap/bin/code`

Conferir que a versão é **1.90 ou superior**. Se for menor, parar e avisar o usuário para atualizar o VS Code.

**Passo 3 — Escolher o `.vsix` de maior versão**

```bash
VSIX=$(ls src-map-*.vsix | sort -V | tail -1)
```

```powershell
$vsix = Get-ChildItem src-map-*.vsix | Sort-Object { [version]($_.BaseName -replace 'src-map-','') } | Select-Object -Last 1
```

**Passo 4 — Instalar (ou atualizar)**

```bash
"<caminho-do-code>" --install-extension "$VSIX" --force
```

`--force` garante a atualização caso já exista uma versão instalada.

**Passo 5 — Verificar**

```bash
"<caminho-do-code>" --list-extensions --show-versions | grep -i src-map
```

No Windows, trocar o `grep` por `Select-String -Pattern src-map`. O resultado esperado é `local-dev.src-map@<versão do .vsix>`. Se não aparecer, reportar o erro exato do passo 4 em vez de tentar outros caminhos.

**Passo 6 — Orientar o usuário (o agente não consegue fazer isso)**

Dizer ao usuário, nesta ordem:

1. Recarregar o VS Code: `Ctrl+Shift+P` (`Cmd+Shift+P` no Mac) → **Developer: Reload Window**.
2. Abrir no VS Code a pasta do projeto React (qualquer repositório com `package.json`), ou definir `srcMap.projectRoot` nas configurações com o caminho dele.
3. Abrir o mapa: ícone **src-map** na barra lateral, ou o comando **src-map: Abrir mapa**.
4. Para ver rota e erros em tempo real: **Iniciar** (sobe o script `dev`/`start` do projeto se preciso e abre um Chrome com perfil próprio) ou **Anexar** (a um Chrome aberto com `--remote-debugging-port=9222`).
5. Se o `code` não foi encontrado no passo 2: no VS Code, rodar **Shell Command: Install 'code' command in PATH** e pedir ao Claude Code para repetir a instalação; ou usar a instalação manual abaixo.
6. Lembrar do aviso de **Privacidade e LGPD** desta página.

## Instalação manual no VS Code

Alternativa quando não for usar o Claude Code para instalar. **Não é preciso ter Node.js** para instalar a extensão (o `.vsix` já leva as dependências); o Node só é necessário para rodar o dev server do seu projeto.

### Requisitos

- VS Code **1.90 ou superior**.
- Chrome ou Edge, para a parte de rota e erros em tempo real.
- Git (só para baixar o repositório; também dá para baixar o `.vsix` direto pelo site do GitHub).

### Passos

1. Baixe o repositório: `git clone https://github.com/marlon-santana/src-map.git` (ou baixe o `.vsix` de maior versão pelo GitHub, em **Download raw file**).
2. Instale: aba **Extensions** (`Ctrl+Shift+X`) → `...` → **Install from VSIX...** e escolha o `src-map-<versão>.vsix`. Ou, no terminal, dentro da pasta: `code --install-extension src-map-<versão>.vsix --force`.
3. Recarregue o VS Code (**Developer: Reload Window**).
4. Abra a pasta do projeto e clique no ícone **src-map** na barra lateral → **Abrir src-map**.

Para atualizar, baixe o `.vsix` mais novo e repita o passo 2.

### Problemas comuns

| Sintoma | O que fazer |
| --- | --- |
| "projeto não encontrado" | Abra no VS Code a pasta do projeto (com `package.json`) ou defina `srcMap.projectRoot`. |
| Poucos cards / dependências sem resolver | Confira os aliases detectados com `npm run index -- <projeto>` e complete em `srcMap.aliases`; em layouts próprios, use `srcMap.srcDir` e `srcMap.sharedDirs`. |
| Iniciar abre a porta errada | Defina `srcMap.appUrl` (e, se o script não for `dev`/`start`, `srcMap.devCommand`). |
| O ícone **src-map** não aparece | Rode **Developer: Reload Window** e confirme em Extensions que "src-map" está habilitada. |
| **Anexar** diz que a porta 9222 não responde | Abra o Chrome com `--remote-debugging-port=9222 --user-data-dir=<pasta>` ou use **Iniciar**. |
| Os cards não ficam vermelhos | Só entram erros de código do app (frames na pasta do código). Erros dentro de libs deixam só o card da rota vermelho. |
| Nenhum componente "montado" nem clique | O app precisa estar em modo dev com `_debugSource` (React ≤ 18). No React 19 só rota e erros funcionam. |

## Como usar

- Clique num card para ver a pasta do componente e as dependências; clique num arquivo para abri-lo. `↗` no card abre o componente principal direto.
- A busca acha cards (nome, rota, arquivos da pasta) e arquivos da pasta do código.
- **Iniciar** — se o app não responde na URL detectada, abre um terminal com o dev server do projeto; em seguida abre um Chrome com perfil próprio (a sessão de login fica salva nele) já no app.
- **Anexar** — conecta a um Chrome já aberto com `--remote-debugging-port=9222`. Em abas já carregadas a rota e os erros funcionam; recarregue a aba só se os componentes montados não aparecerem.
- **Desconectar** — para de observar. O Chrome continua aberto.
- **Cliques na tela do sistema** — com o Chrome conectado, clicar em qualquer elemento do app faz aparecer, na barra **cliques** (abaixo do rastro de rotas), um chip com o elemento (`<button>`, `<Select />`), o `data-testid`, o `arquivo:linha` do JSX onde ele foi escrito e o componente que o renderiza. O card dono do arquivo ganha destaque azul e o mapa rola até ele (**seguir clique**). Clicar no chip abre o arquivo na linha do elemento; o `×` fecha o chip. Se o clique cair dentro de um filho ou de uma lib (ex.: o `<button>` interno de um componente do MUI), o chip aponta o `<Componente />` mais próximo escrito no projeto (fora de `node_modules`). Precisa do React em modo dev (`_debugSource`), como os componentes montados.
- Filtros e controles do cabeçalho: abas **Mapa / Grafo / Erros**, papéis, "esconder compartilhados", **seguir rota atual**, **seguir clique**, **mostrar caminho laranja**, "mostrar rotas", **Limpar erros**, Reindexar. Scroll dá zoom e arrastar move o canvas.

## Privacidade e LGPD

- Tudo roda **localmente** na sua máquina; nada é enviado a um servidor.
- Só metadados, em memória. O código **nunca** guarda nem mostra: mensagem de erro, corpo de request/response, query string. IDs, CPFs e e-mails em paths viram `:id`. O Chrome entrega a descrição do erro ao processo da extensão, mas o código lê só o nome da classe (`TypeError`) e os frames.
- O perfil do Chrome criado por **Iniciar** guarda a sessão do app no disco da extensão (como um navegador normal). Apague a pasta `chrome-profile` no armazenamento global da extensão se não quiser isso.
- Cliques: a extensão injeta, só no navegador, um ouvinte de clique (nada é escrito no repo). Dele saem apenas nome da tag/componente, `arquivo:linha`, nomes dos componentes pais e o `data-testid` (com números longos e UUIDs trocados por `:id`). **Nunca** saem o texto da tela, valores de campos, classes, `href`, `aria-label` nem a posição do mouse. O chip mostra só isso, em memória (últimos 10).
- **Não compartilhe prints** do mapa ou do app sem conferir se há dados pessoais ou credenciais visíveis.
- Use apenas em máquinas autorizadas e em conformidade com a política de uso de IA e de dados da sua empresa.

## Configuração

Todas opcionais; vazio = detecção automática. Dá para definir por usuário ou por workspace (`.vscode/settings.json` do projeto).

- `srcMap.projectRoot` — caminho do projeto.
- `srcMap.srcDir` — pasta do código, relativa ao projeto (padrão `src/` ou a raiz).
- `srcMap.appUrl` — URL do app em dev.
- `srcMap.devCommand` — comando do botão **Iniciar** (ex.: `yarn dev --host`).
- `srcMap.debugPort` — porta de depuração do Chrome (padrão `9222`).
- `srcMap.chromePath` — `chrome.exe`/`msedge.exe`; vazio = detecta.
- `srcMap.aliases` — aliases extras, ex.: `{ "@app": "src/app" }`.
- `srcMap.sharedDirs` — pastas de compartilhados, relativas à pasta do código, ex.: `["components", "design-system"]`.
- `srcMap.infraPaths` — encanamento HTTP, ex.: `["services/api/http/", "lib/fetcher.ts"]`.
- `srcMap.laneOrder` — ordem das faixas, ex.: no `proz-frontend`, `["Admin", "Professor", "Student", "Shared", "PDF"]` (sem isso, ordem alfabética).

## Desenvolvimento

```bash
git clone https://github.com/marlon-santana/src-map.git
cd src-map
npm install
npm run start:extension -- <caminho do projeto>   # Extension Development Host com o projeto aberto
npm run index -- <caminho do projeto>             # perfil detectado (aliases, porta, comando) + resumo do índice, sem VS Code
npm run index -- <caminho do projeto> --config srcmap.json   # mesmas chaves das configurações srcMap.*
npm test                                          # inclui projetos de exemplo (Vite, Next.js, React Native, layout próprio)
```

Também dá para abrir esta pasta no VS Code e pressionar `F5`. Para empacotar uma versão nova:

```bash
npx @vscode/vsce package --allow-missing-repository --skip-license
code --install-extension src-map-<versão>.vsix --force
```

O publisher `local-dev` no `package.json` é um identificador local; troque-o por um publisher registrado antes de publicar no Marketplace.
