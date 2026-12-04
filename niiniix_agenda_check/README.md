# NiiNiiX Agenda-check


Home Assistant-app voor de Raspberry Pi 4. De app gebruikt een blijvende Chromium-sessie voor NiiNiiX-boekingen en de SMG-kameragenda. Je logt zelf in via de beveiligde Home Assistant-ingang; de Pi heeft geen monitor of toetsenbord nodig.


## Werking


- Iedere tien minuten leest de app eigen websiteboekingen (`NNX-`) en handmatige WordPress-boekingen (`HAND-`) voor de komende veertien kalendermaanden en vergelijkt die met SMG-kamer 804.
- Geannuleerde boekingen en agenda-items uit andere bronnen worden overgeslagen.
- Zodra het SMG-tijdvak inclusief schoonmaak is afgelopen, slaat de app de boeking over bij volgende controles. Hiervoor geldt de lokale tijd in Rosmalen.
- Voor een toekomstige boeking maakt hij alleen een ontbrekend SMG-event van het type Bezet: van starttijd tot minstens 30 minuten na de eindtijd, afgerond op het eerstvolgende kwartier dat SMG aanbiedt.
- Een bestaand passend Bezet-event wordt herkend en niet dubbel aangemaakt.
- Bij een ander boekingsblok, een gewijzigde boeking of een onduidelijke overlap maakt de app niets aan en waarschuwt hij.
- De app wijzigt of verwijdert geen bestaande SMG-events en verandert geen WordPress-boekingen.
- Als WordPress of SMG uitlogt of niet bereikbaar is, plaatst de app geen blok. Hij meldt de storing op het Home Assistant-dashboard en probeert na 1, 2, 4 en 8 minuten opnieuw; daarna maximaal elke tien minuten. Na herstel gaat het normale controle-interval van tien minuten weer lopen.
- Bij een geslaagde automatische sluiting verschijnt ook een dashboardmelding.


## Een afgeschermde test uitvoeren


De optionele instellingen `test_booking_ref` en `test_booking_month` beperken een controle tijdelijk tot één exacte WordPress-referentie in één kalendermaand. Stel beide alleen in voor een afgesproken testboeking; daarna moeten ze weer leeg worden gemaakt. Zonder testreferentie leest de app de normale periode van veertien maanden.


## Dashboardmeldingen


De app verstuurt dashboardmeldingen naar de ingestelde lokale Home Assistant-webhook. Daarvoor heeft de add-on `homeassistant_api: true` nodig en gebruikt hij de `SUPERVISOR_TOKEN` uitsluitend voor een POST naar die webhook. Home Assistant beschrijft deze machtiging als beheerderstoegang tot de volledige Core API via de Supervisor-proxy; de machtiging zelf is dus breder dan het gebruik door de app. Laat `local_only` aanstaan en behandel de webhook-ID als een wachtwoord.


1. Maak in Home Assistant een automatisering met een Webhook-trigger. Laat "Alleen toegankelijk vanaf het lokale netwerk" aanstaan en gebruik alleen de methode POST.
2. Gebruik de acties uit dashboard-automation.yaml. Vervang de voorbeeld-webhook-ID door de ID die Home Assistant voor de automatisering heeft gemaakt.
3. Vul diezelfde webhook-ID in bij Instellingen > Apps > NiiNiiX Agenda-check > Configuratie > Dashboard webhook ID.
4. Zorg dat Browser Mod op het Home Assistant-scherm is geregistreerd. De automatisering maakt ook een blijvende melding die zichtbaar blijft als het dashboard niet openstaat.
5. Bij een verlopen login bevat de melding een knop om de Pi-browser te openen, waar je handmatig op SMG of WordPress kunt inloggen. Bij een netwerkstoring vraagt de melding om de verbinding te controleren; de app probeert daarna automatisch opnieuw.


Behandel de webhook-ID als een wachtwoord en zet hem niet in openbare code.


## Installeren en inloggen


Voeg de repository toe via Instellingen > Apps > App-repositories en installeer de update. Open daarna de webinterface van de app en log zelf in op WordPress en SMG in de twee Chromium-tabbladen. De app bewaart de sessie alleen in de afgeschermde app-data op de Pi.


Na een herstart of update kan een nieuwe login nodig zijn. Als de sessie verloopt, verschijnt daar een melding van op Home Assistant.



