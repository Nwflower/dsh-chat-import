<div align="center">

<img src="./assets/dci-promo.png" alt="Imagen promocional de DSH Chat Import" width="100%" />

# DSH Chat Import

**Un complemento de importación de sesiones para DeepSeek Harness: importa con un solo clic el historial de conversaciones de otros agentes y sigue conversando en DeepSeek Harness.**

> **Continúa todas tus sesiones en DSH.**

[![English](https://img.shields.io/badge/lang-English-blue.svg)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md) [![Español](https://img.shields.io/badge/lang-Espa%C3%B1ol-orange.svg)](README.es.md) [![Português (Brasil)](https://img.shields.io/badge/lang-Portugu%C3%AAs%20%28Brasil%29-green.svg)](README.pt-BR.md)

[![versión](https://img.shields.io/npm/v/dsh-chat-import?style=flat&label=version&color=4D6BFE)](https://www.npmjs.com/package/dsh-chat-import)
[![descargas](https://img.shields.io/npm/dm/dsh-chat-import?style=flat&label=downloads&color=4D6BFE)](https://www.npmjs.com/package/dsh-chat-import)
[![Estrellas en GitHub](https://img.shields.io/github/stars/Nwflower/dsh-chat-import?style=flat&label=%E2%98%85&color=08C)](https://github.com/Nwflower/dsh-chat-import)
[![GitCode](https://img.shields.io/badge/GitCode-mirror-4D6BFE?style=flat)](https://gitcode.com/Nwflower/dsh-chat-import)
[![licencia](https://img.shields.io/badge/license-MIT-2EA44F?style=flat)](LICENSE)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![Instalar desde dsh.so](https://www.dsh.so/badge/install/dsh-chat-import.svg)](https://www.dsh.so/artifact/dsh-chat-import/)

</div>


## Fuentes de datos compatibles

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

## Instalación

> Requiere dsh `>=0.1.5-rc.1 <0.5.0`. Verificado en las series 0.1.x–0.3.x y en 0.4.0-alpha.1; `engines.dsh` declara ese intervalo.
> De forma predeterminada, las importaciones usan el formato nativo de sesiones del sistema anfitrión, incluso cuando el almacén de sesiones de DSH está vacío.

1. Instala desde una terminal

```bash
dsh plugin --profile web add dsh-chat-import                    # paquete npm
```

2. También puedes instalarlo desde el [mercado de complementos (Plugin Marketplace)](https://github.com/dsh-market/dsh-market)

## Uso

1. Importa conversaciones desde la interfaz gráfica

  Haz clic en **Importar sesiones** (**Import sessions**) en la parte inferior de la barra lateral izquierda para abrir la ventana de importación. Con el tema DSH Claude Style, ese botón está en el menú de la cuenta, abajo a la izquierda. Selecciona las conversaciones que quieras e impórtalas con un solo clic.

  Si se elimina una sesión de DSH importada, la lista **Importar** (**Import**) se actualiza sola y esa fila vuelve a figurar como no importada, así que puedes importarla de nuevo. Si el sistema anfitrión no envía el aviso, pulsa **Refresh**.

  Cada fila tiene sus propias herramientas: haz **doble clic** en una fila para previsualizar la conversación (una simulación de solo lectura que omite las inyecciones del complemento y contrae las llamadas a herramientas en una sola línea); selecciona **En el contenido** (**In content**) en el cuadro de búsqueda para buscar en el cuerpo de los mensajes en lugar de en los títulos; **oculta** una fila de forma reversible; envía a la papelera de reciclaje un archivo de origen que contenga una sola sesión; o **arrastra la fila a un espacio de trabajo** en la barra lateral izquierda para importarla allí. En este último caso, se ajustan las marcas de tiempo para que la sesión aparezca al principio de la lista. Consulta las reglas exactas en [docs/USAGE.md](docs/USAGE.md).

  Si el archivo viene de otro lugar —una exportación de una aplicación web, un script que escribiste o una herramienta que no figura en la lista del complemento—, usa **Importar desde archivo** (**Import from file**) en la parte superior de la misma ventana. Escribe una ruta local y pulsa Intro, o pulsa **Elegir…** (**Choose…**) para seleccionar archivos. Si la ruta corresponde a una carpeta, se te preguntará si quieres buscar en las subcarpetas. Revisa la vista previa y después importa el archivo. Si la detección falla, se muestra por qué falló cada analizador y se indica qué habilidad convierte ese formato.

  <table>
    <tr>
      <td align="center" width="50%"><img src="./docs/panel-light.png" alt="Panel de importación — tema claro" /></td>
      <td align="center" width="50%"><img src="./docs/panel-dark.png" alt="Panel de importación — tema oscuro" /></td>
    </tr>
    <td align="center" width="20%"><a href="https://www.autoclaw.cn/"><img src="./assets/agents/autoclaw.svg" width="56" height="56" alt="AutoClaw" /><br /><b>AutoClaw</b></a></td>
    <td align="center" width="20%"><a href="https://today.ai"><img src="./assets/agents/today.svg" width="56" height="56" alt="Today" /><br /><b>Today</b></a></td>
    <td align="center" width="20%"><a href="#usage"><img src="./assets/agents/officeace.svg" width="56" height="56" alt="OfficeAce" /><br /><b>OfficeAce</b></a></td>
    <td align="center" width="20%"><a href="docs/IMPORT-GUIDE.md"><img src="./assets/agents/joyclaw.svg" width="56" height="56" alt="JoyClaw" /><br /><b>JoyClaw</b></a></td>
  </table>

  > Estas capturas también usan la paleta DeepSeek de [DSH Claude Style](https://github.com/Nwflower/dsh-claude-style), otro complemento de temas del mismo autor. Reproduce la apariencia y la experiencia de uso de Claude Code Desktop dentro de DSH e incluye dos paletas, una para Claude y otra para DeepSeek. Si el tema predeterminado no es de tu agrado, pruébalo. Los espacios de trabajo y las sesiones de las capturas son datos de ejemplo.

2. Importa mediante una llamada a una herramienta del agente

```
# Ejemplos de llamadas
import_chat({ format: "claude", path: "~/.claude/projects" })
import_chat({ format: "chatgpt", path: "~/Downloads/chatgpt-export/conversations.json" })
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
```

Para agrupar e importar sesiones de Cursor, se da prioridad al registro local de espacios de trabajo de Cursor: se busca por ID de conversación y solo se aceptan directorios existentes. La importación siempre vuelve a leer el registro; la detección guarda en caché las lecturas correctas e invalida la caché cuando cambia la base de datos o su WAL. Los errores del sistema de archivos y los casos de JSON mal formado se contabilizan en los avisos de diagnóstico. Si no hay una entrada utilizable, se recurre a decodificar el nombre del directorio del proyecto que figura en la transcripción.

## Configuración

Para que quienes usan la TUI puedan acceder a ellas, las herramientas de este complemento se inyectan en el contexto de forma predeterminada. En la configuración puedes **desactivar la inyección** o dejarla en modo parcial, lo que ahorra una cantidad considerable de tokens.

El uso completo de las herramientas y los comandos se describe en **[docs/USAGE.md](docs/USAGE.md)**.

Los complementos de terceros pueden llamar a `scanDiscover()`, `importPath()`, `importAll()` y `resumeSummary()` en el servicio opcional `chatImport` del sistema anfitrión. Estos métodos reutilizan los mismos procesos de detección, importación, importación por lotes y generación de resúmenes para el traspaso que las herramientas y los comandos integrados. El resultado de importar una sola sesión incluye `sessionId`. Si el servicio no está disponible, los complementos que lo llaman deben seguir funcionando con funcionalidad reducida.

## Funciones

| Función | Dónde encontrarla | Descripción |
| --- | --- | --- |
| Importar | Panel lateral, pestaña «Importar» («Import») | Importa conversaciones de otros agentes conservando el razonamiento, los resultados de las llamadas a herramientas y, opcionalmente, los prompts del sistema |
| Importar desde archivo | «Importar desde archivo» («Import from file») en el panel / `/import <path>` | Cualquier archivo o directorio local: detección en tres niveles (formato explícito > marcador de contenido > prueba de analizadores), vista previa antes de importar, una pregunta opcional sobre si buscar en subcarpetas al elegir un directorio y, si fallan todos los analizadores, instrucciones listas para enviar a un agente y la habilidad registrada `dsh-chat-import-convert` |
| Deshacer importación | Panel lateral, pestaña «Historial» («History») | Consulta el historial de importación y elimina las sesiones creadas por este complemento |
| Exportar | Herramienta de contexto | Serializa las sesiones de DSH a los formatos de otros agentes |
| Ignorar | Automático y mediante `/import-ignore` | Al archivar o eliminar una sesión, ocultarla en el panel o quitar un espacio de trabajo, se registra el origen para omitirlo en las siguientes búsquedas; `/import-ignore [list | add | remove]` permite gestionar la tabla |

Al detectar sesiones de Codex, se da prioridad al título guardado en `session_index.jsonl` (`thread_name`), de modo que los cambios de nombre hechos en Codex siguen apareciendo. Solo si no hay un título indexado se usa el primer mensaje real del usuario, que se extrae igual que durante la importación, sin el contexto inyectado de la página. El índice de títulos se lee línea por línea y se usa el último registro de título válido de cada sesión.

Para determinar la hora de actividad, la detección de sesiones de Codex toma la marca de tiempo válida más reciente dentro de tramos acotados al inicio y al final de la transcripción y combina los resultados de las distintas páginas del registro de ejecución. La fecha de modificación del archivo se usa como alternativa cuando la transcripción no contiene ninguna marca de tiempo, de modo que se puede obtener la hora de actividad incluso si el servicio de archivos del sistema anfitrión no proporciona fechas de modificación. Una marca de tiempo dentro de un registro truncado puede pasar desapercibida.

También se detectan e importan las sesiones derivadas de Claude Code, creadas desde el menú de sesiones de las versiones recientes de la aplicación de escritorio o con `--fork-session`. La transcripción de una sesión derivada comienza con una copia exacta de los registros de la sesión original y añade los propios a partir del punto de bifurcación. Por eso, para identificar la transcripción principal se examinan **ambos extremos** del archivo: si el nombre del archivo sin la extensión aparece en cualquiera de los dos, el archivo corresponde a esa sesión. La identidad de la sesión viene dada por el **último** `sessionId` de la transcripción. Antes de aplicar esta regla, estos archivos se clasificaban como transcripciones auxiliares de subagentes y se omitían por completo. El tramo inicial copiado, que es el historial de la sesión original, se conserva en el registro porque forma parte del contexto de la sesión derivada. Por lo tanto, ambas sesiones comparten un tramo del historial.

El formato `opencowork` detecta la versión anterior de openCoWork (`~/.open-cowork/data.db`) y NextCoWork (`~/.next-cowork/data/nextcowork.db`) según sus esquemas de SQLite. Conserva el texto, el razonamiento, las llamadas a herramientas y sus resultados, los títulos, los directorios de trabajo y las marcas de tiempo. Se excluyen las sesiones de subagentes de NextCoWork. Los bloques desconocidos o mal formados y los resultados de herramientas sin una llamada correspondiente se notifican como `unknownEvents` y `orphanResults`, respectivamente. No se reconstruyen las referencias a adjuntos que requieren archivos auxiliares ni los metadatos de compactación nativos.

En Windows, la detección de Hermes busca en `%LOCALAPPDATA%\hermes` y `~/.hermes`, y usa `~/AppData/Local/hermes` si no está definida la variable `LOCALAPPDATA`. En macOS y Linux busca en `~/.hermes`.

## Documentación

| Documento | Descripción |
| --- | --- |
| [Referencia de uso](docs/USAGE.md) | Parámetros completos, ejemplos y casos límite de todas las herramientas y los comandos |
| [Protocolo de intercambio](docs/INTERCHANGE.md) | Protocolo de intercambio v1 y formato del paquete |
| [Guía de conversión](docs/INTERCHANGE-GUIDE.md) | Instrucciones de la habilidad para agentes: cómo convertir cualquier transcripción en un documento de intercambio v1 que se pueda importar |
| [Guía de importación](docs/IMPORT-GUIDE.md) | Instrucciones de la habilidad para agentes: tabla de formatos, referencia de parámetros y reglas de reimportación de `import_chat` |
| [Migración de la configuración](docs/SETTINGS-MIGRATION.md) | Migración de la página de configuración del complemento de DSH 0.1.5 a 0.1.7 (errores medidos y procedimiento de compatibilidad) |
| [Registro de cambios](CHANGELOG.md) | Historial de versiones |
| [Hoja de ruta](docs/ROADMAP.md) | Qué falta por hacer, qué está previsto y qué se excluye expresamente |
| [Cómo contribuir](docs/CONTRIBUTING.md) | Configuración del entorno de desarrollo, reglas para los commits, seguridad y privacidad |

## Enlaces relacionados

> ¿Necesitas migrar la **configuración** (habilidades, hooks y ajustes globales) en lugar del historial de conversaciones? Prueba [dsh-movein](https://github.com/sjh9714/dsh-movein).

## Historial de estrellas

[![Gráfico del historial de estrellas](https://api.star-history.com/chart?repos=Nwflower/dsh-chat-import&type=date&legend=top-left&sealed_token=sAq09Z4DmwD843pzhg7azZtfXs8zW_Xij3fvCo3Ns1BGAgNeP_Zl1xU9YiUacS74_EzDXKHFpW3Bfj13ClcEMRzAhh4mVrl4a20ijURAGU_Oz6RROQYDYw)](https://www.star-history.com/?type=date&repos=Nwflower%2Fdsh-chat-import)
