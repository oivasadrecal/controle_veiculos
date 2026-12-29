# Controle de Vencimentos da Frota (Multi-Base)

Aplicação web em **HTML, CSS e JavaScript puro** integrada ao **Firebase Firestore** para acompanhar vencimentos de **Dielétrico** (6 meses), **Tacógrafo** (2 anos) e **Acústico** (1 ano), com semáforo visual (**alerta amarelo 15 dias antes**) e painel de disponibilidade operacional.

## Links Isolados por Base

Cada base acessa sua própria coleção isolada no Firebase Firestore (sem misturar nem alterar dados de outra base):

| Base | Link de Acesso | Coleção no Firestore |
| --- | --- | --- |
| **OTNB-CX** (padrão) | `https://oivasadrecal.github.io/controle_veiculos/` | `viaturas` |
| **OTNB-NI** | `https://oivasadrecal.github.io/controle_veiculos/?base=otnb-ni` | `viaturas_otnb_ni` |
| **OTNB-QM** | `https://oivasadrecal.github.io/controle_veiculos/?base=otnb-qm` | `viaturas_otnb_qm` |

## Regras do Firestore (Console do Firebase → Firestore Database → Regras)

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /viaturas/{docId} {
      allow read, write: if true;
    }
    match /viaturas_otnb_ni/{docId} {
      allow read, write: if true;
    }
    match /viaturas_otnb_qm/{docId} {
      allow read, write: if true;
    }
  }
}
```

## Exportar & Atalho no Celular

- **Exportar:** clique em **Exportar** no topo para baixar **Planilha Excel (.csv)**, **Relatório PDF / Imprimir** ou **Backup completo (.json)** já nomeado com a sigla da base.
- **Celular:** abra o link da sua base no Chrome (Android) ou Safari (iPhone) e toque em **Adicionar à tela inicial** — cada base cria seu próprio ícone (`Frota OTNB-CX`, `Frota OTNB-NI` ou `Frota OTNB-QM`).
