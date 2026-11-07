# @platicamx/assembly-cli

CLI del equipo para crear y administrar apps de Assembly: SvelteKit + Supabase
desplegadas en Cloud Run, a partir de `platicamx/svelte-saas-template`.

```bash
npm i -g @platicamx/assembly-cli
assembly login
assembly create mi-app --owner owner@cliente.com --company "Cliente S.A."
```

`create` crea el repo en GitHub, el proyecto de Supabase, el servicio de Cloud Run y el usuario
owner (contraseña temporal, se muestra una sola vez), corre las migraciones, despliega, clona el
repo y deja el `.env` listo. Si se interrumpe, vuelve a correrlo y retoma donde se quedó.

| Comando | Qué hace |
|---|---|
| `assembly login` / `logout` / `whoami` | Sesión con tu cuenta del portal |
| `assembly create <nombre> --owner <correo>` | Crea y despliega una app nueva |
| `assembly list` | Apps del equipo |
| `assembly status <nombre>` | Estado, URL y enlaces |
| `assembly env pull <nombre>` | `.env` con tu llave personal de Supabase (revoca la anterior) |
| `assembly deploy <nombre>` | Migra y despliega `main` |
| `assembly secrets set\|list\|unset <nombre> [NOMBRE]` | Llaves de APIs externas en producción (Secret Manager → Cloud Run) |
| `assembly logs <nombre> [-f] [--errors] [--since 2h]` | Logs de producción de la app |
| `assembly email <nombre>` | Activa el correo (invitaciones, restablecer contraseña, `sendEmail()`); reaplica plantillas |
| `assembly types <nombre>` | Regenera `src/lib/types/database.ts` desde la base real (sin Docker) |
| `assembly isolate <nombre>` | Mueve una app creada antes de v0.5 a sus propias identidades de GCP |
| `assembly backup <nombre> [--out carpeta]` | Respaldo completo en tu máquina: tablas, usuarios (con sus contraseñas), archivos de Storage y llaves. No cambia nada |
| `assembly shutdown <nombre>` | Respalda la app y la apaga para que no cueste: borra Supabase, Cloud Run y secretos y archiva el repo |
| `assembly restore <nombre> --from <carpeta>` | Vuelve a subir una app apagada desde su respaldo (misma URL, mismos usuarios) |
| `assembly reset-owner <nombre>` | Nueva contraseña temporal para el owner |
| `assembly destroy <nombre>` | Elimina Cloud Run, Supabase y secretos sin respaldo; archiva el repo |

## Apagar y volver a subir una app

Supabase no permite pausar proyectos en plan Pro, así que apagar una app es respaldarla y borrar lo
que cuesta:

1. `assembly shutdown mi-app` cierra la app al público, guarda el respaldo en
   `~/assembly-backups/mi-app-<fecha>/` y lo verifica. El servicio revisa que coincida fila por fila
   con la base y solo entonces borra el proyecto de Supabase, el servicio de Cloud Run y los
   secretos, y archiva el repo. Si algo falla antes de borrar, la app vuelve a abrirse.
2. `assembly restore mi-app --from ~/assembly-backups/mi-app-<fecha>` crea un proyecto nuevo de
   Supabase, corre las migraciones del repo, carga tablas, usuarios y archivos tal como estaban,
   vuelve a poner las llaves y el correo, y despliega en la misma URL.

El respaldo es una carpeta de archivos legibles (`manifest.json`, `db/*.ndjson`, `storage/`,
`secrets.env`). Tiene datos personales y llaves: guárdalo en un lugar seguro y nunca en un repo.
Las sesiones no se guardan (cada quien vuelve a iniciar sesión) y los agentes MCP se reconectan.

Los comandos funcionan igual para personas y agentes: fuera de una terminal interactiva (agentes, CI)
la salida es texto plano, sin animaciones, y `secrets set` lee el valor de stdin.

## Seguridad

- El CLI no contiene credenciales de la empresa. Habla solo con el servicio de Assembly, que guarda
  los tokens de GitHub, Supabase y GCP en Secret Manager.
- `assembly login` usa un código de un solo uso con PKCE y una redirección a `127.0.0.1`. El token
  se guarda en `~/.config/assembly/credentials.json` con permisos `600`, vence en 60 días y se
  revoca con `assembly logout`.
- Cada app corre con su propia identidad de GCP (`run-<app>`) y solo ella lee sus secretos. Solo el
  repo de la app puede desplegarla (`ci-<app>`, por Workload Identity Federation).
- Cada `.env` lleva una llave secreta de Supabase **personal**: `env pull` revoca la anterior, y un
  admin puede revocar cualquiera sin afectar a los demás.
- Dependencias mínimas (`@clack/prompts`). Las versiones se publican desde GitHub Actions con
  *trusted publishing* y *provenance*; no existe ningún token de npm.

## Desarrollo

```bash
npm install
npm run build
ASSEMBLY_API_URL=http://localhost:5173 node dist/index.js login   # contra assembly-systems local
```

Publicar: sube la versión en `package.json`, haz commit y crea un release `vX.Y.Z` en GitHub.
