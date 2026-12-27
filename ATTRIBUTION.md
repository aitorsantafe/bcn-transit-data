# Atribució i condicions d'ús de dades obertes (`bcn-transit-data`)

Aquest repositori republica exclusivament catàlegs estàtics de parades, línies i trams afectats per al funcionament fora de línia i l'autoactualització de **BCN Trajecte**, procedents de fonts públiques oficials:

- **FGC (Ferrocarrils de la Generalitat de Catalunya):** Dades obertes GTFS (`https://www.fgc.cat/google/google_transit.zip`) sota llicència **Creative Commons Reconeixement 4.0 Internacional (CC BY 4.0)**.
- **TRAM (Trambaix i Trambesòs):** Dades obertes GTFS (`https://opendata.tram.cat/GTFS/zip/TBX.zip` i `TBS.zip`) publicades per TRAM.
- **AMB (Àrea Metropolitana de Barcelona):** Dades obertes GTFS (`https://www.ambmobilitat.cat/OpenData/google_transit.zip`) reutilitzades d'acord amb la **Llei 37/2007** i les condicions d'ús de dades obertes de l'AMB, amb citació de la font i data d'actualització a `manifest.json`.
- **TMB (Transports Metropolitans de Barcelona):** Les parades i línies base de Metro/Bus TMB provenen del portal de dades obertes de TMB (`https://developer.tmb.cat/`) sota les seves condicions d'ús específiques (citant TMB com a font i sense alterar la informació oficial). Aquest workflow diari no descarrega ni modifica el GTFS de TMB sense clau; manté les referències base atribuïdes a TMB.
- **Generalitat de Catalunya (Rodalies) i ATM:** Avisos de talls oficials (`affectedSegments.json`) segons fonts públiques de `gencat.cat` i `atm.cat`.
