public with sharing class WeatherService {
    private static final Integer MAX_FORECAST_DAYS_AFTER_TODAY = 15;

    public static Weather getResortWeather(String location, Date dateToCheck) {
        validateRequest(location, dateToCheck);

        String geocodeEndpoint =
            'https://geocoding-api.open-meteo.com/v1/search?name=' +
            EncodingUtil.urlEncode(location.trim(), 'UTF-8') +
            '&count=1&language=en&format=json';
        HttpResponse geocodeResponse = sendGet(geocodeEndpoint, 'Open-Meteo geocoding');
        Map<String, Object> geocodeBody = (Map<String, Object>) JSON.deserializeUntyped(
            geocodeResponse.getBody()
        );
        List<Object> results = (List<Object>) geocodeBody.get('results');
        if (results == null || results.isEmpty()) {
            throw new CalloutException('No geocoding result was found for the supplied location.');
        }

        Map<String, Object> place = (Map<String, Object>) results[0];
        Decimal latitude = decimalValue(place.get('latitude'));
        Decimal longitude = decimalValue(place.get('longitude'));
        if (latitude == null || longitude == null) {
            throw new CalloutException('Open-Meteo returned no coordinates for the supplied location.');
        }

        String forecastEndpoint =
            'https://api.open-meteo.com/v1/forecast?latitude=' + String.valueOf(latitude) +
            '&longitude=' + String.valueOf(longitude) +
            '&daily=temperature_2m_min,temperature_2m_max' +
            '&temperature_unit=celsius&timezone=auto' +
            '&start_date=' + String.valueOf(dateToCheck) +
            '&end_date=' + String.valueOf(dateToCheck) +
            '&forecast_days=' + String.valueOf(MAX_FORECAST_DAYS_AFTER_TODAY + 1);
        HttpResponse forecastResponse = sendGet(forecastEndpoint, 'Open-Meteo forecast');
        Map<String, Object> forecastBody = (Map<String, Object>) JSON.deserializeUntyped(
            forecastResponse.getBody()
        );
        Map<String, Object> daily = (Map<String, Object>) forecastBody.get('daily');
        if (daily == null) {
            throw new CalloutException('Open-Meteo returned no daily forecast for the requested date.');
        }

        List<Object> dates = (List<Object>) daily.get('time');
        List<Object> minimums = (List<Object>) daily.get('temperature_2m_min');
        List<Object> maximums = (List<Object>) daily.get('temperature_2m_max');
        Integer dateIndex = dates == null ? -1 : dates.indexOf(String.valueOf(dateToCheck));
        if (
            dateIndex < 0 || minimums == null || maximums == null ||
            dateIndex >= minimums.size() || dateIndex >= maximums.size()
        ) {
            throw new CalloutException('Open-Meteo returned no forecast values for the requested date.');
        }

        Decimal minimumC = decimalValue(minimums[dateIndex]);
        Decimal maximumC = decimalValue(maximums[dateIndex]);
        if (minimumC == null || maximumC == null) {
            throw new CalloutException('Open-Meteo returned incomplete temperature values.');
        }

        Weather weather = new Weather();
        weather.location = String.valueOf(place.get('name'));
        weather.forecastDate = dateToCheck;
        weather.latitude = latitude;
        weather.longitude = longitude;
        weather.timezone = String.valueOf(forecastBody.get('timezone'));
        weather.minTemperatureC = minimumC.setScale(1, RoundingMode.HALF_UP);
        weather.minTemperatureF = toFahrenheit(minimumC);
        weather.maxTemperatureC = maximumC.setScale(1, RoundingMode.HALF_UP);
        weather.maxTemperatureF = toFahrenheit(maximumC);
        weather.description =
            'For ' + weather.location + ' on ' + String.valueOf(dateToCheck) +
            ', Open-Meteo forecasts a low of ' + String.valueOf(weather.minTemperatureC) +
            '°C (' + String.valueOf(weather.minTemperatureF) + '°F) and a high of ' +
            String.valueOf(weather.maxTemperatureC) + '°C (' +
            String.valueOf(weather.maxTemperatureF) + '°F).';
        return weather;
    }

    private static void validateRequest(String location, Date dateToCheck) {
        if (String.isBlank(location)) {
            throw new CalloutException('A location is required for a weather forecast.');
        }
        if (dateToCheck == null || dateToCheck <= Date.today()) {
            throw new CalloutException('The forecast date must be in the future.');
        }
        if (dateToCheck > Date.today().addDays(MAX_FORECAST_DAYS_AFTER_TODAY)) {
            throw new CalloutException('The forecast date is outside Open-Meteo’s 16-day forecast window.');
        }
    }

    private static HttpResponse sendGet(String endpoint, String sourceName) {
        HttpRequest request = new HttpRequest();
        request.setEndpoint(endpoint);
        request.setMethod('GET');
        request.setTimeout(20000);
        HttpResponse response = new Http().send(request);
        if (response.getStatusCode() < 200 || response.getStatusCode() >= 300) {
            throw new CalloutException(
                sourceName + ' returned HTTP ' + String.valueOf(response.getStatusCode()) + '.'
            );
        }
        return response;
    }

    private static Decimal decimalValue(Object value) {
        if (value == null) return null;
        try {
            return Decimal.valueOf(String.valueOf(value));
        } catch (Exception ignored) {
            return null;
        }
    }

    private static Decimal toFahrenheit(Decimal celsius) {
        return (celsius * 9 / 5 + 32).setScale(1, RoundingMode.HALF_UP);
    }

    public class Weather {
        @InvocableVariable
        public String location;

        @InvocableVariable
        public Date forecastDate;

        @InvocableVariable
        public Decimal latitude;

        @InvocableVariable
        public Decimal longitude;

        @InvocableVariable
        public String timezone;

        @InvocableVariable
        public Decimal minTemperatureC;

        @InvocableVariable
        public Decimal minTemperatureF;

        @InvocableVariable
        public Decimal maxTemperatureC;

        @InvocableVariable
        public Decimal maxTemperatureF;

        @InvocableVariable
        public String description;
    }
}
