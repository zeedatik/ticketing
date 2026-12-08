#!/usr/bin/env python3
"""Seguimiento diario del costo de AWS: actualiza el historial en CSV y la seccion de costos del README.

Lee el gasto acumulado del mes de AWS Budgets (la API no tiene costo, a diferencia de Cost Explorer), calcula el gasto
del dia como la diferencia con el registro anterior y reescribe el bloque del README delimitado por los marcadores
COSTOS-DIARIOS. Solo usa la biblioteca estandar y el AWS CLI.

Uso (lo ejecuta a diario .github/workflows/costos.yml con credenciales temporales por OIDC):
    python3 scripts/update-costs.py [--account ID] [--budget-name NOMBRE] [--csv RUTA] [--readme RUTA]
"""
import argparse
import csv
import datetime as dt
import json
import os
import re
import subprocess
import sys

INICIO = "<!-- COSTOS-DIARIOS:INICIO -->"
FIN = "<!-- COSTOS-DIARIOS:FIN -->"
CAMPOS = ["fecha_utc", "acumulado_mes_usd", "gasto_del_dia_usd", "pronostico_mes_usd", "limite_usd"]


def aws(*args):
    return subprocess.run(["aws", *args], check=True, capture_output=True, text=True).stdout.strip()


def leer_presupuesto(cuenta, nombre):
    """Devuelve (gasto acumulado del mes, pronostico del mes o None, limite)."""
    b = json.loads(aws("budgets", "describe-budget", "--account-id", cuenta, "--budget-name", nombre,
                       "--output", "json"))["Budget"]
    calc = b.get("CalculatedSpend", {})
    actual = float(calc.get("ActualSpend", {}).get("Amount", 0))
    pron = calc.get("ForecastedSpend", {}).get("Amount")
    return actual, (float(pron) if pron is not None else None), float(b["BudgetLimit"]["Amount"])


def leer_csv(ruta):
    if not os.path.exists(ruta):
        return []
    with open(ruta, newline="", encoding="utf-8") as f:
        return sorted(csv.DictReader(f), key=lambda r: r["fecha_utc"])


def escribir_csv(ruta, filas):
    with open(ruta, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=CAMPOS)
        w.writeheader()
        w.writerows(filas)


def registrar(filas, hoy, actual, pron, limite):
    """Agrega o reemplaza la fila de hoy. El gasto del dia es la diferencia con el registro anterior del mismo mes
    (repartida entre los dias transcurridos si el flujo se salto alguno)."""
    hoy_s = hoy.isoformat()
    filas = [f for f in filas if f["fecha_utc"] != hoy_s]
    previas = [f for f in filas if f["fecha_utc"] < hoy_s]
    prev = previas[-1] if previas else None
    if prev and prev["fecha_utc"][:7] == hoy_s[:7]:
        dias = max(1, (hoy - dt.date.fromisoformat(prev["fecha_utc"])).days)
        gasto = max(0.0, actual - float(prev["acumulado_mes_usd"])) / dias
    else:
        gasto = actual  # primer registro del mes: todo lo acumulado hasta ahora
    filas.append({
        "fecha_utc": hoy_s,
        "acumulado_mes_usd": f"{actual:.4f}",
        "gasto_del_dia_usd": f"{gasto:.4f}",
        "pronostico_mes_usd": "" if pron is None else f"{pron:.4f}",
        "limite_usd": f"{limite:.4f}",
    })
    return sorted(filas, key=lambda r: r["fecha_utc"])


def render(filas, ahora):
    ult = filas[-1]
    act, lim = float(ult["acumulado_mes_usd"]), float(ult["limite_usd"])
    pron = ult["pronostico_mes_usd"]
    pct = act / lim * 100 if lim else 0.0
    out = [
        f"Última actualización automática: {ahora:%Y-%m-%d %H:%M} UTC, con el presupuesto de AWS Budgets (consulta sin costo).",
        "",
        "| Dato | Valor |",
        "|---|---|",
        f"| Gasto acumulado del mes | {act:.4f} USD |",
        f"| Gasto estimado de hoy | {float(ult['gasto_del_dia_usd']):.4f} USD |",
        f"| Pronóstico del mes | {'sin pronóstico todavía' if pron == '' else f'{float(pron):.4f} USD'} |",
        f"| Límite del presupuesto | {lim:.2f} USD |",
        f"| Porcentaje del límite usado | {pct:.2f} % |",
        "",
        "Últimos 7 días:",
        "",
        "| Fecha (UTC) | Gasto del día (USD) | Acumulado del mes (USD) |",
        "|---|---|---|",
    ]
    for f in reversed(filas[-7:]):
        out.append(f"| {f['fecha_utc']} | {float(f['gasto_del_dia_usd']):.4f} | {float(f['acumulado_mes_usd']):.4f} |")
    out += [
        "",
        "AWS actualiza el presupuesto con un retraso de varias horas, por lo que el gasto de un día puede ajustarse al "
        "siguiente. El primer registro de cada mes muestra todo lo acumulado desde el día 1. Historial completo: "
        "`docs/evidencias/costos-diarios.csv`.",
    ]
    return "\n".join(out)


def actualizar_readme(ruta, bloque):
    with open(ruta, encoding="utf-8") as f:
        txt = f.read()
    patron = re.compile(re.escape(INICIO) + r".*?" + re.escape(FIN), re.S)
    if not patron.search(txt):
        sys.exit(f"No se encontraron los marcadores {INICIO} y {FIN} en {ruta}")
    nuevo = patron.sub(lambda _m: f"{INICIO}\n{bloque}\n{FIN}", txt, count=1)
    with open(ruta, "w", encoding="utf-8") as f:
        f.write(nuevo)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--account", help="ID de la cuenta (por defecto, la de las credenciales actuales)")
    p.add_argument("--budget-name", default="mesa-ayuda-dev-monthly-budget")
    p.add_argument("--csv", default="docs/evidencias/costos-diarios.csv")
    p.add_argument("--readme", default="README.md")
    a = p.parse_args()

    cuenta = a.account or aws("sts", "get-caller-identity", "--query", "Account", "--output", "text")
    actual, pron, limite = leer_presupuesto(cuenta, a.budget_name)
    ahora = dt.datetime.now(dt.timezone.utc)
    filas = registrar(leer_csv(a.csv), ahora.date(), actual, pron, limite)
    escribir_csv(a.csv, filas)
    actualizar_readme(a.readme, render(filas, ahora))
    print(f"Registro de {ahora.date()}: acumulado {actual:.4f} USD, limite {limite:.2f} USD, {len(filas)} filas en el historial")


if __name__ == "__main__":
    main()
