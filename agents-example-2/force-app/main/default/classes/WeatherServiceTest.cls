@isTest
private class WeatherServiceTest {
    @isTest
    static void rejectsCurrentDateBeforeAnyCallout() {
        Boolean rejected = false;
        try {
            WeatherService.getResortWeather('Paris', Date.today());
        } catch (CalloutException error) {
            rejected = error.getMessage().contains('future');
        }
        Assert.isTrue(rejected, 'Today must be rejected before the external weather API is called.');
    }

    @isTest
    static void requiresLocationBeforeAnyCallout() {
        Boolean rejected = false;
        try {
            WeatherService.getResortWeather(' ', Date.today().addDays(1));
        } catch (CalloutException error) {
            rejected = error.getMessage().contains('location');
        }
        Assert.isTrue(rejected, 'A missing location must be rejected before the external API is called.');
    }

    @isTest
    static void rejectsDatesOutsideForecastWindowBeforeAnyCallout() {
        Boolean rejected = false;
        try {
            WeatherService.getResortWeather('Paris', Date.today().addDays(16));
        } catch (CalloutException error) {
            rejected = error.getMessage().contains('forecast window');
        }
        Assert.isTrue(rejected, 'Dates outside the provider forecast window must fail explicitly.');
    }
}
