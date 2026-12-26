<div align="center">

<img src="./assets/dci-promo.png" alt="Imagem promocional do DSH Chat Import" width="100%" />

# DSH Chat Import

**Um plugin de importação de sessões para o DeepSeek Harness: importe o histórico de conversas de outros agentes com um clique e continue a conversa no DeepSeek Harness.**

> **Continue todas as suas sessões no DSH.**

[![English](https://img.shields.io/badge/lang-English-blue.svg)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md) [![Español](https://img.shields.io/badge/lang-Espa%C3%B1ol-orange.svg)](README.es.md) [![Português (Brasil)](https://img.shields.io/badge/lang-Portugu%C3%AAs%20%28Brasil%29-green.svg)](README.pt-BR.md)

[![versão](https://img.shields.io/npm/v/dsh-chat-import?style=flat&label=version&color=4D6BFE)](https://www.npmjs.com/package/dsh-chat-import)
[![Número de downloads](https://img.shields.io/npm/dm/dsh-chat-import?style=flat&label=downloads&color=4D6BFE)](https://www.npmjs.com/package/dsh-chat-import)
[![Estrelas no GitHub](https://img.shields.io/github/stars/Nwflower/dsh-chat-import?style=flat&label=%E2%98%85&color=08C)](https://github.com/Nwflower/dsh-chat-import)
[![GitCode](https://img.shields.io/badge/GitCode-mirror-4D6BFE?style=flat)](https://gitcode.com/Nwflower/dsh-chat-import)
[![licença](https://img.shields.io/badge/license-MIT-2EA44F?style=flat)](LICENSE)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![Instalar pelo dsh.so](https://www.dsh.so/badge/install/dsh-chat-import.svg)](https://www.dsh.so/artifact/dsh-chat-import/)

</div>


## Fontes de dados compatíveis

<table>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/anthropics/claude-code"><img src="./assets/agents/claude.svg" width="56" height="56" alt="Claude Code" /><br /><b>Claude Code</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/openai/codex"><img src="./assets/agents/codex.svg" width="56" height="56" alt="Codex" /><br /><b>Codex</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/google-gemini/gemini-cli"><img src="./assets/agents/gemini.svg" width="56" height="56" alt="Gemini CLI" /><br /><b>Gemini CLI</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/aaif-goose/goose"><img src="./assets/agents/goose.svg" width="56" height="56" alt="Goose" /><br /><b>Goose</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/charmbracelet/crush"><img src="./assets/agents/crush.svg" width="56" height="56" alt="Crush" /><br /><b>Crush</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/qoderAI/qoder-cli"><img src="./assets/agents/qoder.svg" width="56" height="56" alt="Qoder CLI" /><br /><b>Qoder CLI</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/MoonshotAI/kimi-cli"><img src="./assets/agents/kimi.svg" width="56" height="56" alt="Kimi CLI" /><br /><b>Kimi CLI</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/MoonshotAI/kimi-code"><img src="./assets/agents/kimi.svg" width="56" height="56" alt="Kimi Code" /><br /><b>Kimi Code</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/esengine/DeepSeek-Reasonix"><img src="./assets/agents/reasonix.svg" width="56" height="56" alt="Reasonix" /><br /><b>Reasonix</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/anomalyco/opencode"><img src="./assets/agents/opencode.svg" width="56" height="56" alt="OpenCode" /><br /><b>OpenCode</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/AIDotNet/NextCoWork"><img src="./assets/agents/opencowork.svg" width="56" height="56" alt="openCoWork / NextCoWork" /><br /><b>openCoWork</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/XiaomiMiMo/MiMo-Code"><img src="./assets/agents/mimocode.svg" width="56" height="56" alt="MiMo Code" /><br /><b>MiMo Code</b></a></td>
    <td align="center" width="20%"><a href="https://z.ai"><img src="./assets/agents/zcode.svg" width="56" height="56" alt="ZCode" /><br /><b>ZCode</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/xai-org/grok-build"><img src="./assets/agents/grokbuild.svg" width="56" height="56" alt="Grok Build" /><br /><b>Grok Build</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/openclaw/openclaw"><img src="./assets/agents/openclaw.svg" width="56" height="56" alt="OpenClaw" /><br /><b>OpenClaw</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/Kilo-Org/kilocode"><img src="./assets/agents/kilocode.svg" width="56" height="56" alt="Kilo Code" /><br /><b>Kilo Code</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/1jehuang/jcode"><img src="./assets/agents/jcode.svg" width="56" height="56" alt="jcode" /><br /><b>jcode</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/badlogic/pi-mono"><img src="./assets/agents/pi.svg" width="56" height="56" alt="Pi Coding Agent" /><br /><b>Pi Coding Agent</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/can1357/oh-my-pi"><img src="./assets/agents/omp.svg" width="56" height="56" alt="oh-my-pi" /><br /><b>oh-my-pi</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/NousResearch/hermes-agent"><img src="./assets/agents/hermes.svg" width="56" height="56" alt="Hermes" /><br /><b>Hermes</b></a></td>
    <td align="center" width="20%"><a href="https://cursor.com"><img src="./assets/agents/cursor.svg" width="56" height="56" alt="Cursor" /><br /><b>Cursor</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/cline/cline"><img src="./assets/agents/cline.svg" width="56" height="56" alt="Cline" /><br /><b>Cline</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/continuedev/continue"><img src="./assets/agents/continue.svg" width="56" height="56" alt="Continue" /><br /><b>Continue</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/zed-industries/zed"><img src="./assets/agents/zed.svg" width="56" height="56" alt="Zed" /><br /><b>Zed</b></a></td>
    <td align="center" width="20%"><a href="https://antigravity.google"><img src="./assets/agents/antigravity.svg" width="56" height="56" alt="Antigravity" /><br /><b>Antigravity</b></a></td>
    <td align="center" width="20%"><a href="https://chatgpt.com"><img src="./assets/agents/chatgpt.svg" width="56" height="56" alt="ChatGPT" /><br /><b>ChatGPT</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/gabotechs/workbuddy"><img src="./assets/agents/workbuddy.svg" width="56" height="56" alt="WorkBuddy" /><br /><b>WorkBuddy</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="https://github.com/QwenLM/qwen-code"><img src="./assets/agents/qwen.svg" width="56" height="56" alt="Qwen" /><br /><b>Qwen</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/deepseek-ai/deepseek-harness"><img src="./assets/agents/dsh.svg" width="56" height="56" alt="DSH" /><br /><b>DSH</b></a></td>
    <td align="center" width="20%"><a href="https://www.teleai.com.cn/product/super-agent"><img src="./assets/agents/teleagent.svg" width="56" height="56" alt="TeleAgent" /><br /><b>TeleAgent</b></a></td>
    <td align="center" width="20%"><a href="https://www.trae.ai/"><img src="./assets/agents/trae.svg" width="56" height="56" alt="Trae Work" /><br /><b>Trae Work</b></a></td>
    <td align="center" width="20%"><a href="https://www.doubao.com/download/desktop"><img src="./assets/agents/doubao.svg" width="56" height="56" alt="Doubao" /><br /><b>Doubao</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/mistralai/mistral-vibe"><img src="./assets/agents/vibe.svg" width="56" height="56" alt="Mistral Vibe" /><br /><b>Mistral Vibe</b></a></td>
    <td align="center" width="20%"><a href="https://codearts.huaweicloud.com/"><img src="./assets/agents/codearts.svg" width="56" height="56" alt="CodeArts Desktop" /><br /><b>CodeArts Desktop</b></a></td>
    <td align="center" width="20%"><a href="https://copilot.tencent.com/"><img src="./assets/agents/codebuddy.svg" width="56" height="56" alt="CodeBuddy Code" /><br /><b>CodeBuddy Code</b></a></td>
  </tr>
  <tr>
    <td align="center" width="20%"><a href="#uso"><img src="./assets/agents/local-jsonl.svg" width="56" height="56" alt="JSONL local" /><br /><b>JSONL local</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/microsoft/vscode"><img src="./assets/agents/copilot.svg" width="56" height="56" alt="Copilot VS Code" /><br /><b>Copilot VS Code</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/github/copilot-cli"><img src="./assets/agents/copilot.svg" width="56" height="56" alt="Copilot CLI" /><br /><b>Copilot CLI</b></a></td>
    <td align="center" width="20%"><a href="https://github.com/CherryHQ/cherry-studio"><img src="./assets/agents/cherrystudio.svg" width="56" height="56" alt="Cherry Studio" /><br /><b>Cherry Studio</b></a></td>
  </tr>
</table>

## Instalação

> Requer dsh `>=0.1.5-rc.1 <0.5.0`. Verificado nas séries 0.1.x–0.3.x e em 0.4.0-alpha.1; `engines.dsh` declara esse intervalo.
> Por padrão, as importações usam o formato nativo de sessões do host, mesmo quando o armazenamento de sessões do DSH está vazio.

1. Instale pelo terminal

```bash
dsh plugin --profile web add dsh-chat-import                    # pacote npm
```

2. Ou instale pela [loja de plugins (Plugin Marketplace)](https://github.com/dsh-market/dsh-market)

## Uso

1. Importe conversas pela interface gráfica

  Clique em **Importar sessões** (**Import sessions**) na parte inferior da barra lateral esquerda para abrir a janela de importação. No tema DSH Claude Style, esse botão fica no menu da conta, no canto inferior esquerdo. Selecione as conversas que quiser e importe-as com um clique.

  Quando uma sessão importada do DSH é excluída, a lista **Importar** (**Import**) se atualiza sozinha e a linha volta a aparecer como não importada, então você pode importá-la de novo. Se o host não enviar o aviso, clique em **Refresh**.

  Cada linha tem suas próprias ferramentas: dê um **clique duplo** em uma linha para visualizar a conversa (uma simulação somente leitura que ignora as injeções do plugin e recolhe as chamadas de ferramentas em uma única linha); selecione **No conteúdo** (**In content**) na caixa de busca para pesquisar no corpo das mensagens em vez de nos títulos; **oculte** uma linha de forma reversível; mova para a lixeira um arquivo de origem com uma única sessão; ou **arraste a linha para um espaço de trabalho** na barra lateral esquerda para importá-la para lá. Nesse último caso, os registros de data e hora são ajustados para que a sessão apareça no topo da lista. Veja as regras exatas em [docs/USAGE.md](docs/USAGE.md).

  Se o arquivo veio de outro lugar — uma exportação de um aplicativo web, um script que você escreveu ou uma ferramenta que o plugin não lista —, use **Importar de arquivo** (**Import from file**) na parte superior da mesma janela. Digite um caminho local e pressione Enter, ou clique em **Escolher…** (**Choose…**) para selecionar arquivos. Se o caminho indicar uma pasta, o painel perguntará se deve buscar nas subpastas. Confira a prévia e então importe. Se a detecção falhar, o painel informa por que cada analisador falhou e indica a habilidade que converte o formato.

  <table>
    <tr>
      <td align="center" width="50%"><img src="./docs/panel-light.png" alt="Painel de importação — tema claro" /></td>
      <td align="center" width="50%"><img src="./docs/panel-dark.png" alt="Painel de importação — tema escuro" /></td>
    </tr>
    <td align="center" width="20%"><a href="https://www.autoclaw.cn/"><img src="./assets/agents/autoclaw.svg" width="56" height="56" alt="AutoClaw" /><br /><b>AutoClaw</b></a></td>
    <td align="center" width="20%"><a href="https://today.ai"><img src="./assets/agents/today.svg" width="56" height="56" alt="Today" /><br /><b>Today</b></a></td>
    <td align="center" width="20%"><a href="#usage"><img src="./assets/agents/officeace.svg" width="56" height="56" alt="OfficeAce" /><br /><b>OfficeAce</b></a></td>
    <td align="center" width="20%"><a href="docs/IMPORT-GUIDE.md"><img src="./assets/agents/joyclaw.svg" width="56" height="56" alt="JoyClaw" /><br /><b>JoyClaw</b></a></td>
  </table>

  > Estas capturas de tela também usam a paleta DeepSeek do [DSH Claude Style](https://github.com/Nwflower/dsh-claude-style), outro plugin de tema do mesmo autor. Ele recria a aparência e a experiência de uso do Claude Code Desktop no DSH e inclui duas paletas, uma do Claude e outra do DeepSeek. Se o tema padrão não for do seu agrado, experimente. Os espaços de trabalho e as sessões das capturas são dados de exemplo.

2. Importe por meio de uma chamada de ferramenta do agente

```
# Exemplos de chamadas
import_chat({ format: "claude", path: "~/.claude/projects" })
import_chat({ format: "chatgpt", path: "~/Downloads/chatgpt-export/conversations.json" })
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
```

Ao agrupar e importar sessões do Cursor, o plugin dá preferência ao registro local de espaços de trabalho do Cursor: a busca é feita pelo ID da conversa e só aceita diretórios existentes. A importação sempre relê o registro; a descoberta mantém em cache as leituras bem-sucedidas e invalida o cache quando o banco de dados ou o WAL muda. Casos de JSON malformado e falhas no sistema de arquivos são contabilizados nos avisos de diagnóstico. Quando não há uma entrada utilizável, o plugin recorre à decodificação do nome do diretório do projeto que consta na transcrição.

## Configuração

Para atender a quem usa a TUI, as ferramentas deste plugin são injetadas no contexto por padrão. Nas configurações, você pode **desativar a injeção** ou usar a injeção parcial, o que economiza uma boa quantidade de tokens.

O uso completo das ferramentas e dos comandos está em **[docs/USAGE.md](docs/USAGE.md)**.

Plugins de terceiros podem chamar `scanDiscover()`, `importPath()`, `importAll()` e `resumeSummary()` no serviço opcional `chatImport` do host. Esses métodos reutilizam os fluxos que as ferramentas e os comandos integrados também usam: descoberta, importação, importação em lote e geração de resumos para repasse. O resultado da importação de uma única sessão inclui `sessionId`. Se o serviço estiver indisponível, os plugins que o chamam devem continuar funcionando com recursos reduzidos.

## Recursos

| Recurso | Onde acessar | Descrição |
| --- | --- | --- |
| Importar | Painel lateral, aba “Importar” (“Import”) | Importe conversas de outros agentes, preservando o raciocínio, os resultados das chamadas de ferramentas e, opcionalmente, os prompts do sistema |
| Importar de arquivo | “Importar de arquivo” (“Import from file”) no painel / `/import <path>` | Qualquer arquivo ou diretório local: detecção em três níveis (formato explícito > marcador no conteúdo > tentativa com cada analisador), prévia antes da importação, pergunta opcional sobre a busca em subpastas quando o caminho é um diretório e, se todos os analisadores falharem, instruções prontas para enviar a um agente e a habilidade registrada `dsh-chat-import-convert` |
| Desfazer importação | Painel lateral, aba “Histórico” (“History”) | Consulte o histórico de importações e exclua as sessões criadas por este plugin |
| Exportar | Ferramenta de contexto | Serialize as sessões do DSH para os formatos de outros agentes |
| Ignorar | Automático e via `/import-ignore` | Ao arquivar ou excluir uma sessão, ocultá-la no painel ou remover um espaço de trabalho, a origem é registrada para ser ignorada nas próximas varreduras; `/import-ignore [list | add | remove]` gerencia a tabela |

Na descoberta de sessões do Codex, o plugin dá preferência ao título salvo em `session_index.jsonl` (`thread_name`), de modo que uma renomeação feita no Codex continue aparecendo. Só quando não há um título indexado ele usa a primeira mensagem real do usuário, extraída da mesma forma que na importação, sem o contexto injetado da página. O índice de títulos é lido linha por linha, e vale o último registro de título válido de cada sessão.

Para determinar o horário de atividade, a descoberta de sessões do Codex usa o registro válido de data e hora mais recente em trechos delimitados no início e no fim da transcrição e combina os resultados das várias páginas do registro de execução. A data de modificação do arquivo é usada quando a transcrição não contém nenhum registro de data e hora. Por isso, ainda é possível obter o horário de atividade quando o serviço de arquivos do host não expõe datas de modificação. Um registro de data e hora dentro de uma entrada truncada pode passar despercebido.

As sessões derivadas do Claude Code, criadas pelo menu de sessões das versões mais recentes do aplicativo para desktop ou com `--fork-session`, também são descobertas e importadas. A transcrição de uma sessão derivada começa com uma cópia exata dos registros da sessão original e acrescenta os próprios registros a partir do ponto de bifurcação. Por isso, para identificar a transcrição principal, o plugin verifica **as duas extremidades** do arquivo: se o nome do arquivo sem a extensão aparece em qualquer uma delas, o arquivo corresponde àquela sessão. A identidade da sessão é determinada pelo **último** `sessionId` na transcrição. Antes dessa regra, esses arquivos eram classificados como transcrições auxiliares de subagentes e ignorados por completo. O trecho inicial copiado, que contém o histórico da sessão original, permanece no registro porque faz parte do contexto da sessão derivada. Assim, as duas sessões compartilham um trecho do histórico.

O formato `opencowork` detecta a versão legada do openCoWork (`~/.open-cowork/data.db`) e o NextCoWork (`~/.next-cowork/data/nextcowork.db`) pelos esquemas SQLite. Ele preserva texto, raciocínio, chamadas de ferramentas e seus resultados, títulos, diretórios de trabalho e registros de data e hora. As sessões de subagentes do NextCoWork são excluídas. Blocos desconhecidos ou malformados e resultados de ferramentas sem uma chamada correspondente são informados como `unknownEvents` e `orphanResults`, respectivamente. Referências a anexos que dependem de arquivos auxiliares e metadados nativos de compactação não são reconstruídos.

No Windows, a descoberta do Hermes procura em `%LOCALAPPDATA%\hermes` e `~/.hermes`; usa `~/AppData/Local/hermes` como alternativa quando `LOCALAPPDATA` não está definida. No macOS e no Linux, procura em `~/.hermes`.

## Documentação

| Documento | Descrição |
| --- | --- |
| [Referência de uso](docs/USAGE.md) | Parâmetros completos, exemplos e casos-limite de todas as ferramentas e todos os comandos |
| [Protocolo de intercâmbio](docs/INTERCHANGE.md) | Protocolo de intercâmbio v1 e formato do pacote |
| [Guia de conversão](docs/INTERCHANGE-GUIDE.md) | Instruções da habilidade para agentes: como converter qualquer transcrição em um documento de intercâmbio v1 pronto para importação |
| [Guia de importação](docs/IMPORT-GUIDE.md) | Instruções da habilidade para agentes: tabela de formatos, referência de parâmetros e regras de reimportação do `import_chat` |
| [Migração de configurações](docs/SETTINGS-MIGRATION.md) | Migração da página de configurações do plugin do DSH 0.1.5 para o 0.1.7 (erros medidos e procedimento de compatibilidade) |
| [Registro de alterações](CHANGELOG.md) | Histórico de versões |
| [Roteiro do projeto](docs/ROADMAP.md) | O que ainda não foi feito, o que está planejado e o que está explicitamente fora do escopo |
| [Como contribuir](docs/CONTRIBUTING.md) | Preparação do ambiente de desenvolvimento, regras para commits, segurança e privacidade |

## Links relacionados

> Precisa migrar a **configuração** (habilidades, hooks e configurações globais) em vez do histórico de conversas? Experimente o [dsh-movein](https://github.com/sjh9714/dsh-movein).

## Histórico de estrelas

[![Gráfico do histórico de estrelas](https://api.star-history.com/chart?repos=Nwflower/dsh-chat-import&type=date&legend=top-left&sealed_token=sAq09Z4DmwD843pzhg7azZtfXs8zW_Xij3fvCo3Ns1BGAgNeP_Zl1xU9YiUacS74_EzDXKHFpW3Bfj13ClcEMRzAhh4mVrl4a20ijURAGU_Oz6RROQYDYw)](https://www.star-history.com/?type=date&repos=Nwflower%2Fdsh-chat-import)
