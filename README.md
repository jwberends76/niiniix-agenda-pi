# NiiNiiX Agenda-check (pilot)

Home Assistant-app voor de Raspberry Pi 4. De eerste versie opent een blijvende Chromium-sessie voor WordPress en SMG. Log zelf in via de beveiligde Home Assistant-ingang; de browser bewaart de sessie alleen in de afgeschermde app-data.

De pilot vergelijkt alleen. Hij maakt, wijzigt of verwijdert geen SMG-events en verandert geen WordPress-boekingen. Het controle-interval is tien minuten. Resultaten bevatten alleen boekingsreferentie, datum, tijden en controle-uitkomst.

## Installatie

Voeg deze repository toe via Instellingen → Apps → App-repositories en installeer NiiNiiX Agenda-check. Open de webinterface van de app en log zelf in op WordPress en SMG in de twee Chromium-tabbladen. Wacht op de app-logregel CONTROLEKLAAR.

De eerste start bouwt Chromium op de Pi; dit kan even duren. Deel de app-data of het browserprofiel niet.

## Controle

De scanner kijkt drie maanden vooruit. Per eigen websiteboeking verwacht hij in SMG kamer 804 één generieke Bezet-periode van de starttijd tot de eindtijd plus 30 minuten schoonmaak. Bij ontbreken of afwijking meldt hij ACTIE_NODIG. Hij voert geen herstelactie uit.

Als een site uitlogt of verificatie toont, stopt de scan voor die site. Rond verificatie zelf af in het Chromium-venster.
