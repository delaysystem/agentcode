public with sharing class CheckWeather {
    @InvocableMethod(
        label='Check Weather'
        description='Check the real weather forecast for a location on a future date within the next 16 days.'
    )
    public static List<WeatherResponse> getWeather(List<WeatherRequest> requests) {
        if (requests == null || requests.isEmpty()) {
            throw new CalloutException('At least one weather request is required.');
        }
        if (requests.size() > 50) {
            throw new CalloutException('A weather action can process at most 50 requests at a time.');
        }

        List<WeatherResponse> responses = new List<WeatherResponse>();
        for (WeatherRequest request : requests) {
            if (request == null) {
                throw new CalloutException('A weather request cannot be empty.');
            }
            WeatherResponse response = new WeatherResponse();
            response.weather = WeatherService.getResortWeather(request.location, request.dateToCheck);
            responses.add(response);
        }
        return responses;
    }

    public class WeatherRequest {
        @InvocableVariable(
            required=true
            description='The city, town, or other location for the forecast.'
        )
        public String location;

        @InvocableVariable(
            required=true
            description='Future forecast date in yyyy-MM-dd format. The forecast service supports dates up to 16 days from today.'
        )
        public Date dateToCheck;
    }

    public class WeatherResponse {
        @InvocableVariable(description='Weather data returned by the live forecast service.')
        public WeatherService.Weather weather;
    }
}
